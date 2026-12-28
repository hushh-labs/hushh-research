import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useIdentityVerificationStatus } from "@/hooks/use-identity-verification-status";
import { CacheService } from "@/lib/services/cache-service";

const state = vi.hoisted(() => ({
  api: vi.fn(),
  user: { getIdToken: vi.fn(async () => "fixture") },
  generation: 1,
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: state.user, userId: "owner", isAuthenticated: true, loading: false }),
}));
vi.mock("@/lib/onboarding/one-capabilities", () => ({ isOneCapabilityEnabled: () => true }));
vi.mock("@/lib/auth/session-owner", () => ({
  getAuthSessionGeneration: () => state.generation,
  subscribeAuthSessionGeneration: () => () => undefined,
  isValidatedAuthSessionOwnerCurrent: (owner: { generation: number }) =>
    owner.generation === state.generation,
}));
vi.mock("@/lib/services/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/services/api-client")>()),
  apiJson: state.api,
}));

const failure = {
  status: "requires_input",
  errorCode: "document_expired",
  verifiedAt: null,
  failure_code: "document_expired",
  failure_category: "document",
  user_summary: "The ID has expired.",
  recovery_action: "Use a current, unexpired U.S. photo ID.",
  retryable: true,
  can_resume_existing_session: true,
};

describe("signed-in identity status", () => {
  beforeEach(() => {
    state.api.mockReset();
    state.generation = 1;
  });
  afterEach(() => {
    cleanup();
    CacheService.getInstance().clear();
  });

  it("surfaces only public recovery fields and never launches verification", async () => {
    state.api.mockResolvedValue({ ...failure, last_error: { reason: "private" }, url: "private" });
    const { result } = renderHook(() => useIdentityVerificationStatus(true));
    await waitFor(() => expect(result.current.status).toEqual(failure));
    expect(state.api).toHaveBeenCalledTimes(1);
    expect(state.api.mock.calls[0][0]).toBe("/api/one/identity-verification/status");
    expect(state.api.mock.calls[0][1].method ?? "GET").toBe("GET");
  });

  it("drops stale failure advice on success and does not reuse the old session", async () => {
    state.api.mockResolvedValueOnce(failure).mockResolvedValueOnce({
      ...failure, status: "verified", errorCode: null, verifiedAt: "2026-01-01T00:00:00Z",
    });
    const { result, rerender } = renderHook(() => useIdentityVerificationStatus());
    await waitFor(() => expect(result.current.status?.status).toBe("requires_input"));
    state.generation++;
    rerender();
    expect(result.current.status).toBeNull();
    await waitFor(() => expect(result.current.status?.status).toBe("verified"));
    expect(result.current.status?.retryable).toBe(false);
    expect(result.current.status?.recovery_action).toBeNull();
    expect(result.current.status?.failure_code).toBeNull();
  });

  it("keeps legacy responses readable without manufacturing retry permission", async () => {
    state.api.mockResolvedValue({
      status: "requires_input", errorCode: "document_expired", verifiedAt: null,
      retryable: "true", can_resume_existing_session: 1,
    });
    const { result } = renderHook(() => useIdentityVerificationStatus());
    await waitFor(() => expect(result.current.status?.status).toBe("requires_input"));
    expect(result.current.status?.errorCode).toBe("document_expired");
    expect(result.current.status?.retryable).toBe(false);
    expect(result.current.status?.can_resume_existing_session).toBe(false);
  });
});
