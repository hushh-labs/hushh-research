import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockApiJson } = vi.hoisted(() => ({
  mockApiJson: vi.fn(),
}));

vi.mock("@/lib/services/api-client", () => ({
  ApiError: class ApiError extends Error {
    constructor(
      message: string,
      public readonly status: number,
      public readonly payload?: unknown,
    ) {
      super(message);
      this.name = "ApiError";
    }
  },
  apiJson: mockApiJson,
}));

vi.mock("@/lib/capacitor", () => ({
  HushhLocation: {
    getPermissionState: vi.fn(),
    getCurrentPosition: vi.fn(),
  },
}));

vi.mock("@/lib/observability/location-events", () => ({
  trackNearbyCheckOutCompleted: vi.fn(),
}));

import { OneLocationService } from "@/lib/one-location/service";
import { ApiError } from "@/lib/services/api-client";

describe("OneLocationService request duration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApiJson.mockResolvedValue({});
  });

  it("retries a timed request with the same operation identity after a lost response", async () => {
    mockApiJson.mockRejectedValueOnce(new ApiError("Gateway timeout", 504));
    mockApiJson.mockResolvedValueOnce({
      request: {
        id: "request_1",
        ownerUserId: "user_b",
        requesterUserId: "user_a",
        status: "pending",
      },
    });

    await OneLocationService.requestAccess({
      vaultOwnerToken: "vault-token",
      ownerUserId: "user_b",
      message: "Can you share?",
      requestedDurationHours: 24,
    });

    expect(mockApiJson).toHaveBeenCalledTimes(2);
    const [path, options] = mockApiJson.mock.calls[0];
    expect(path).toBe("/api/one/location/requests");
    expect(options.method).toBe("POST");
    expect(options.headers).toEqual({
      Authorization: "Bearer vault-token",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(options.body)).toEqual({
      ownerUserId: "user_b",
      message: "Can you share?",
      requestedDurationHours: 24,
      clientOperationId: expect.stringMatching(/^loc_request_/),
    });
    expect(mockApiJson.mock.calls[1]).toEqual(mockApiJson.mock.calls[0]);
  });
});
