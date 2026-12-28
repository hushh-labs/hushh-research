import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  start: vi.fn(),
  user: { uid: "owner-1", getIdToken: vi.fn(async () => "firebase-token") },
}));

vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => ({ user: mocks.user, userId: mocks.user?.uid ?? null }) }));
vi.mock("@/lib/services/public-profile-discovery-service", () => ({
  PublicProfileDiscoveryService: { getStatus: mocks.getStatus, start: mocks.start },
}));

import { PublicProfileDiscoveryCard, PublicProfileDiscoveryEntry } from "@/components/profile/public-profile-discovery-card";

describe("PublicProfileDiscoveryCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getStatus.mockResolvedValue(null);
    mocks.start.mockResolvedValue({ job_id: "job-1", status: "queued" });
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
      consentVersion: "public_profile_discovery_v2",
      externalPhoneConsent: false,
    }));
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
