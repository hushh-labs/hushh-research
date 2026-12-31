import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  getStatus: vi.fn(),
  start: vi.fn(),
  bootstrapState: vi.fn(),
  getCachedBootstrapState: vi.fn(),
  syncDeclinedCapabilities: vi.fn(),
  user: { uid: "owner-1", getIdToken: vi.fn(async () => "firebase-token") },
}));

// The row is off for now. Its own rules still have to hold when it returns.
vi.mock("@/lib/profile/profile-claim-entry", () => ({ PROFILE_CLAIM_ENTRY_SHOWN: true }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.routerPush, replace: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => ({ user: mocks.user, userId: mocks.user?.uid ?? null }) }));
vi.mock("@/lib/services/public-profile-discovery-service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/services/public-profile-discovery-service")>(),
  PublicProfileDiscoveryService: { getStatus: mocks.getStatus, start: mocks.start },
}));
vi.mock("@/lib/services/pre-vault-user-state-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/pre-vault-user-state-service")>();
  class MockPreVaultUserStateService extends actual.PreVaultUserStateService {
    static override getCachedBootstrapState = mocks.getCachedBootstrapState;
    static override bootstrapState = mocks.bootstrapState;
    static override syncDeclinedCapabilities = mocks.syncDeclinedCapabilities;
  }
  return { ...actual, PreVaultUserStateService: MockPreVaultUserStateService };
});

import {
  PublicProfileDiscoveryCard,
  PublicProfileDiscoveryEntry,
  resetPublicProfileDiscoveryEntryStateForTests,
} from "@/components/profile/public-profile-discovery-card";

describe("PublicProfileDiscoveryCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPublicProfileDiscoveryEntryStateForTests();
    mocks.getStatus.mockResolvedValue(null);
    mocks.start.mockResolvedValue({ job_id: "job-1", status: "queued" });
    mocks.getCachedBootstrapState.mockReturnValue(null);
    mocks.bootstrapState.mockResolvedValue({ userId: "owner-1", setupCapabilityDeclinedIds: [] });
    mocks.syncDeclinedCapabilities.mockResolvedValue({ userId: "owner-1", setupCapabilityDeclinedIds: ["profile-discovery"] });
  });

  it("requires public-web consent and keeps phone matching as a separate opt-in", async () => {
    render(<PublicProfileDiscoveryCard userId="owner-1" />);

    expect(await screen.findByText("Claim your public profile")).toBeInTheDocument();
    expect(screen.getByText(/Deleting my account won’t remove the public record/)).toBeInTheDocument();
    const start = screen.getByRole("button", { name: "Start search" });
    expect(start).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /send my verified phone number/i })).not.toBeChecked();
    fireEvent.click(screen.getByLabelText(/I agree to a one-time public web search/));
    expect(start).toBeEnabled();
    fireEvent.click(start);

    await waitFor(() => expect(mocks.start).toHaveBeenCalledWith("firebase-token", {
      consent: true,
      consentVersion: "public_profile_discovery_v3",
      externalPhoneConsent: false,
    }));
  });

  it("keeps an unavailable search code out of the claim dialog", async () => {
    mocks.start.mockRejectedValueOnce(new Error("profile_discovery_unavailable"));
    render(<PublicProfileDiscoveryEntry userId="owner-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Claim your profile" }));
    fireEvent.click(await screen.findByLabelText(/I agree to a one-time public web search/));
    fireEvent.click(screen.getByRole("button", { name: "Start search" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Public profile search is currently unavailable. Please try again later.",
    );
    expect(screen.getByRole("dialog")).not.toHaveTextContent("profile_discovery_unavailable");
  });

  it("does not render for a cohort where discovery is disabled", async () => {
    mocks.getStatus.mockRejectedValue(new Error("profile_discovery_unavailable"));
    const { container } = render(<PublicProfileDiscoveryCard userId="owner-1" />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("opens the compact entry without starting a search or granting consent", async () => {
    render(<PublicProfileDiscoveryEntry userId="owner-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Claim your profile" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(screen.getByText(/Deleting my account won’t remove the public record/)).toBeInTheDocument();
    const start = screen.getByRole("button", { name: "Start search" });
    expect(start).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I agree to a one-time public web search/));
    fireEvent.click(start);
    await waitFor(() => expect(mocks.start).toHaveBeenCalledWith("firebase-token", expect.objectContaining({
      consent: true, externalPhoneConsent: false,
    })));
  });
});
