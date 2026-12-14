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
});
