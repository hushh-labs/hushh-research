import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("@/hooks/use-identity-verification-status", () => ({
  useIdentityVerificationStatus: () => ({
    owner: { userId: "test-owner", generation: 1 },
    status: { status: "requires_input" },
    isAuthenticated: true,
    refresh: fixture.refresh,
  }),
}));

vi.mock("@/lib/onboarding/one-capabilities", () => ({
  isOneCapabilityEnabled: () => true,
}));

import { IdentityVerificationPageClient } from "@/app/one/identity-verification/identity-verification-page-client";

it("keeps live Stripe verification as the single filled flow action", () => {
  render(<IdentityVerificationPageClient />);

  expect(screen.getByRole("button", { name: "Resume on Stripe" })).toHaveAttribute("data-ui-action-size", "flow");
  expect(screen.getByRole("link", { name: "Skip for now" })).toHaveAttribute("data-ui-action-size", "action");
  expect(screen.queryByRole("button", { name: "Start test" })).toBeNull();
});
