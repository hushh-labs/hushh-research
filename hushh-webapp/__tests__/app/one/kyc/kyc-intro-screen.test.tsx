import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  owner: { userId: "owner-1", generation: 1 },
  status: { status: "not_started" } as { status: string; errorCode?: string | null },
  refresh: vi.fn(),
}));

vi.mock("@/hooks/use-identity-verification-status", () => ({
  useIdentityVerificationStatus: () => ({
    owner: fixture.owner,
    status: fixture.status,
    isAuthenticated: true,
    loading: false,
    loadFailed: false,
    getIdToken: vi.fn().mockResolvedValue("token"),
    refresh: fixture.refresh,
  }),
}));

vi.mock("@/lib/onboarding/one-capabilities", () => ({
  isOneCapabilityEnabled: () => true,
}));

import { IdentityVerificationPageClient } from "@/app/one/identity-verification/identity-verification-page-client";
import { kycIntroSessionKey } from "@/app/one/identity-verification/kyc-intro-screen";

describe("KYC initial intro pages (Steps 1 and 2)", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    fixture.owner = { userId: "owner-1", generation: 1 };
    fixture.status = { status: "not_started" };
    fixture.refresh.mockReset();
  });

  it("renders Page 1 (Step 1 of 2) for a not_started user", () => {
    render(<IdentityVerificationPageClient />);

    const section = screen.getByTestId("kyc-intro-screen");
    expect(section).toHaveAttribute("data-step", "0");
    expect(screen.getByText("KYC")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Skip" })).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        name: /You don’t have to stay online\.\s*One submits and tracks your KYC\./i,
      }),
    ).toBeTruthy();
    expect(screen.getByRole("img", { name: "Step 1 of 2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show me how" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue to Stripe" })).toBeNull();
  });

  it("advances to Page 2 on Show me how, supports Back, and finishes on Upload documents", () => {
    render(<IdentityVerificationPageClient />);

    fireEvent.click(screen.getByRole("button", { name: "Show me how" }));

    expect(screen.getByTestId("kyc-intro-screen")).toHaveAttribute("data-step", "1");
    expect(screen.getByRole("button", { name: "Previous screen" })).toHaveTextContent("Back");
    expect(screen.getByRole("button", { name: "Skip" })).toBeTruthy();
    expect(
      screen.getByRole("heading", {
        name: /We verify your documents, then One\s*submits your KYC with your consent\./i,
      }),
    ).toBeTruthy();
    expect(screen.getByRole("img", { name: "Step 2 of 2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Upload documents" })).toBeTruthy();
    expect(window.sessionStorage.getItem(kycIntroSessionKey("owner-1"))).toBeNull();

    // Back returns cleanly to Step 1
    fireEvent.click(screen.getByRole("button", { name: "Previous screen" }));
    expect(screen.getByTestId("kyc-intro-screen")).toHaveAttribute("data-step", "0");
    expect(screen.getByRole("button", { name: "Show me how" })).toBeTruthy();

    // Forward again and complete via Upload documents
    fireEvent.click(screen.getByRole("button", { name: "Show me how" }));
    fireEvent.click(screen.getByRole("button", { name: "Upload documents" }));

    expect(screen.queryByTestId("kyc-intro-screen")).toBeNull();
    expect(screen.getByRole("button", { name: "Continue to Stripe" })).toBeTruthy();
    expect(window.sessionStorage.getItem(kycIntroSessionKey("owner-1"))).toBe("1");
  });

  it("dismisses the intro on Skip from either Page 1 or Page 2 and remembers the owner latch", () => {
    render(<IdentityVerificationPageClient />);

    fireEvent.click(screen.getByRole("button", { name: "Show me how" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));

    expect(screen.queryByTestId("kyc-intro-screen")).toBeNull();
    expect(screen.getByRole("button", { name: "Continue to Stripe" })).toBeTruthy();
    expect(window.sessionStorage.getItem(kycIntroSessionKey("owner-1"))).toBe("1");
  });

  it("bypasses the intro when verification is already in progress or verified", () => {
    fixture.status = { status: "requires_input" };
    render(<IdentityVerificationPageClient />);

    expect(screen.queryByTestId("kyc-intro-screen")).toBeNull();
    expect(screen.getByRole("button", { name: "Resume on Stripe" })).toBeTruthy();
  });

  it("scopes the intro latch to the active owner", () => {
    window.sessionStorage.setItem(kycIntroSessionKey("owner-1"), "1");
    fixture.owner = { userId: "owner-2", generation: 2 };

    render(<IdentityVerificationPageClient />);

    expect(screen.getByTestId("kyc-intro-screen")).toBeTruthy();
  });
});
