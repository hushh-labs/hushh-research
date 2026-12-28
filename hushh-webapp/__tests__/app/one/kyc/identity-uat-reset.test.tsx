import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/services/api-client";

const fixture = vi.hoisted(() => ({
  status: { status: "requires_input" } as Record<string, unknown>,
  getIdToken: vi.fn(async () => "token"),
  reset: vi.fn(),
}));

vi.mock("@/hooks/use-identity-verification-status", () => ({
  useIdentityVerificationStatus: () => ({
    owner: { userId: "test-owner", generation: 1 },
    status: fixture.status,
    isAuthenticated: true,
    getIdToken: fixture.getIdToken,
    refresh: vi.fn(),
  }),
}));

vi.mock("@/lib/onboarding/one-capabilities", () => ({
  isOneCapabilityEnabled: () => true,
}));

vi.mock("@/lib/auth/session-owner", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isValidatedAuthSessionOwnerCurrent: () => true,
}));

vi.mock("@/lib/services/identity-verification-service", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resetIdentityVerification: fixture.reset,
}));

import { IdentityVerificationPageClient } from "@/app/one/identity-verification/identity-verification-page-client";

beforeEach(() => {
  fixture.status = { status: "requires_input", resetAvailable: true };
  fixture.reset.mockReset().mockResolvedValue({ status: "canceled" });
  vi.spyOn(window, "confirm").mockReturnValue(true);
});

afterEach(() => vi.restoreAllMocks());

it("offers the UAT reset only when the server allows it", () => {
  fixture.status = { status: "requires_input" };
  render(<IdentityVerificationPageClient />);
  expect(screen.queryByRole("button", { name: "Reset verification" })).toBeNull();
});

it("resets the owner's own check after they confirm", async () => {
  render(<IdentityVerificationPageClient />);
  fireEvent.click(screen.getByRole("button", { name: "Reset verification" }));
  expect(window.confirm).toHaveBeenCalledOnce();
  await waitFor(() => expect(fixture.reset).toHaveBeenCalledWith(
    { userId: "test-owner", generation: 1 }, fixture.getIdToken,
  ));
});

it("does nothing when the owner cancels the confirmation", () => {
  vi.mocked(window.confirm).mockReturnValue(false);
  render(<IdentityVerificationPageClient />);
  fireEvent.click(screen.getByRole("button", { name: "Reset verification" }));
  expect(fixture.reset).not.toHaveBeenCalled();
});

it("explains when Stripe is still reviewing and the reset must wait", async () => {
  fixture.reset.mockRejectedValue(new ApiError("processing", 409));
  render(<IdentityVerificationPageClient />);
  fireEvent.click(screen.getByRole("button", { name: "Reset verification" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Stripe is still reviewing this check");
});
