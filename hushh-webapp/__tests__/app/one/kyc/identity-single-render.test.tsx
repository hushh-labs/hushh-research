import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  IDENTITY_VERIFICATION_RETURN_EVENT,
  type IdentityVerificationStatus,
} from "@/lib/services/identity-verification-service";

const fixture = vi.hoisted(() => ({
  owner: null as { userId: string; generation: number } | null,
  status: null as IdentityVerificationStatus | null,
  isAuthenticated: false,
  loading: true,
  loadFailed: false,
  refresh: vi.fn(),
}));

vi.mock("@/hooks/use-identity-verification-status", () => ({
  useIdentityVerificationStatus: () => ({
    owner: fixture.owner,
    status: fixture.status,
    isAuthenticated: fixture.isAuthenticated,
    loading: fixture.loading,
    loadFailed: fixture.loadFailed,
    getIdToken: vi.fn().mockResolvedValue("token"),
    refresh: fixture.refresh,
  }),
}));

vi.mock("@/lib/onboarding/one-capabilities", () => ({
  isOneCapabilityEnabled: () => true,
}));

import { IdentityVerificationPageClient } from "@/app/one/identity-verification/identity-verification-page-client";
import { kycIntroSessionKey } from "@/app/one/identity-verification/kyc-intro-screen";

describe("KYC single-mount and settled-state render", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    fixture.owner = null;
    fixture.status = null;
    fixture.isAuthenticated = false;
    fixture.loading = true;
    fixture.loadFailed = false;
    fixture.refresh.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("mounts the verification panel once across auth hydration and does not flash the checklist before status settles", () => {
    const addListenerSpy = vi.spyOn(window, "addEventListener");

    const { rerender } = render(<IdentityVerificationPageClient />);

    // While loading, the full checklist screen must not flash before the settled view.
    expect(screen.queryByRole("heading", { name: "Verify your identity" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "What you’ll need" })).toBeNull();
    expect(screen.getByTestId("kyc-loading-state")).toBeTruthy();

    // Auth settles first, status still pending.
    fixture.owner = { userId: "owner-1", generation: 1 };
    fixture.isAuthenticated = true;
    fixture.loading = false;
    rerender(<IdentityVerificationPageClient />);

    expect(screen.queryByRole("heading", { name: "Verify your identity" })).toBeNull();
    expect(screen.getByTestId("kyc-loading-state")).toBeTruthy();

    // Status settles to not_started -> intro screen mounts once without prior checklist flash.
    fixture.status = { status: "not_started", errorCode: null, verifiedAt: null };
    rerender(<IdentityVerificationPageClient />);

    expect(screen.getByTestId("kyc-intro-screen")).toBeTruthy();
    const returnListenerMounts = addListenerSpy.mock.calls.filter(
      ([eventName]) => eventName === IDENTITY_VERIFICATION_RETURN_EVENT,
    );
    expect(returnListenerMounts).toHaveLength(1);
  });

  it("respects a previously dismissed intro after auth hydrates without remounting", () => {
    window.sessionStorage.setItem(kycIntroSessionKey("owner-1"), "1");
    const { rerender } = render(<IdentityVerificationPageClient />);

    fixture.owner = { userId: "owner-1", generation: 1 };
    fixture.isAuthenticated = true;
    fixture.loading = false;
    fixture.status = { status: "not_started", errorCode: null, verifiedAt: null };
    rerender(<IdentityVerificationPageClient />);

    expect(screen.queryByTestId("kyc-intro-screen")).toBeNull();
    expect(screen.getByRole("button", { name: "Continue to Stripe" })).toBeTruthy();
  });

  it("still resets panel state when switching between two different authenticated owners", () => {
    fixture.owner = { userId: "owner-1", generation: 1 };
    fixture.isAuthenticated = true;
    fixture.loading = false;
    fixture.status = { status: "not_started", errorCode: null, verifiedAt: null };

    const { rerender } = render(<IdentityVerificationPageClient />);
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(screen.queryByTestId("kyc-intro-screen")).toBeNull();

    fixture.owner = { userId: "owner-2", generation: 2 };
    fixture.status = { status: "not_started", errorCode: null, verifiedAt: null };
    rerender(<IdentityVerificationPageClient />);

    expect(screen.getByTestId("kyc-intro-screen")).toBeTruthy();
  });
});
