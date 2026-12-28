import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/services/api-client";
import { CacheService } from "@/lib/services/cache-service";

const { mockApiJson, mockIsOwnerCurrent } = vi.hoisted(() => ({
  mockApiJson: vi.fn(),
  mockIsOwnerCurrent: vi.fn(() => true),
}));

vi.mock("@/lib/services/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/api-client")>()),
  apiJson: (...args: unknown[]) => mockApiJson(...args),
}));

vi.mock("@/lib/auth/session-owner", () => ({
  isValidatedAuthSessionOwnerCurrent: () => mockIsOwnerCurrent(),
}));

import {
  readCachedIdentityVerificationStatus,
  refreshIdentityVerificationStatus,
  resetIdentityVerification,
} from "@/lib/services/identity-verification-service";

describe("identity-verification-service", () => {
  const owner = { userId: "user_404_test", generation: 1 };
  const getIdToken = vi.fn(async () => "id-token");

  beforeEach(() => {
    CacheService.getInstance().clear();
    mockApiJson.mockReset();
    mockIsOwnerCurrent.mockReturnValue(true);
    getIdToken.mockClear();
  });

  afterEach(() => {
    CacheService.getInstance().clear();
  });

  it("caches HTTP 404 as endpoint_unavailable to stop recurring route-transition 404 storms", async () => {
    mockApiJson.mockRejectedValueOnce(new ApiError("Not Found", 404));

    const first = await refreshIdentityVerificationStatus(owner, getIdToken);
    expect(first).toEqual({
      status: "not_started",
      errorCode: "endpoint_unavailable",
      verifiedAt: null,
    });
    expect(readCachedIdentityVerificationStatus(owner)).toEqual(first);

    // Subsequent non-forced reads hit the 5-minute negative cache instead of
    // firing another 404 request on every navigation.
    const second = await refreshIdentityVerificationStatus(owner, getIdToken);
    expect(second).toEqual(first);
    expect(mockApiJson).toHaveBeenCalledTimes(1);
  });

  it("rethrows non-404 errors without poisoning the cache", async () => {
    mockApiJson.mockRejectedValueOnce(new ApiError("Server error", 500));

    await expect(
      refreshIdentityVerificationStatus(owner, getIdToken),
    ).rejects.toThrow("Server error");
    expect(readCachedIdentityVerificationStatus(owner)).toBeNull();
  });

  it("resets on shared UAT, then re-reads status through the sanitized cache", async () => {
    const canceled = {
      status: "canceled", errorCode: null, verifiedAt: null, failure_code: null,
      retryable: true, can_resume_existing_session: false, resetAvailable: true,
    };
    mockApiJson.mockResolvedValueOnce(canceled).mockResolvedValueOnce(canceled);

    const result = await resetIdentityVerification(owner, getIdToken);

    expect(mockApiJson.mock.calls[0][0]).toBe("/api/one/identity-verification/reset");
    expect(mockApiJson.mock.calls[0][1]).toMatchObject({ method: "POST", authRefreshRetry: "never" });
    expect(mockApiJson.mock.calls[1][0]).toBe("/api/one/identity-verification/status");
    expect(result.status).toBe("canceled");
    expect(result.resetAvailable).toBe(true);
    expect(readCachedIdentityVerificationStatus(owner)).toEqual(result);
  });

  it("omits resetAvailable unless the server explicitly offers it", async () => {
    mockApiJson.mockResolvedValueOnce({
      status: "verified", errorCode: null, verifiedAt: "2026-12-18T05:20:08Z", resetAvailable: "true",
    });
    const result = await refreshIdentityVerificationStatus(owner, getIdToken, true);
    expect(result).not.toHaveProperty("resetAvailable");
  });
});
