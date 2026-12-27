import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  owner: { userId: "owner-1", generation: 1 },
  status: {
    status: "verified",
    errorCode: null,
    verifiedAt: "2026-12-27T12:00:00Z",
  } as { status: string; errorCode?: string | null; verifiedAt?: string | null },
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
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";

describe("KYC verified workspace (Documents & Monitoring UI)", () => {
  beforeEach(() => {
    fixture.status = {
      status: "verified",
      errorCode: null,
      verifiedAt: "2026-12-27T12:00:00Z",
    };
    fixture.refresh.mockReset();
  });

  it("renders Documents & Monitoring segmented tabs, searchable Photo ID combobox, dropzone, and verified checklist", () => {
    const { container } = render(<IdentityVerificationPageClient />);

    expect(screen.getByTestId("kyc-workspace-view")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Documents" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "Monitoring" })).toHaveAttribute("aria-selected", "false");
    expect(screen.getByTestId("kyc-verified-banner")).toHaveTextContent("Identity verified");
    expect(screen.getByTestId("kyc-photo-id-dropzone")).toBeTruthy();
    expect(screen.getByText("PDF, JPG or PNG")).toBeTruthy();
    expect(screen.getByText("10 MB max")).toBeTruthy();
    expect(screen.getByText("Personal details")).toBeTruthy();
    expect(screen.getByText("Photo ID")).toBeTruthy();
    expect(screen.getByText("Selfie")).toBeTruthy();
    // Zero raw OS <select> elements per design-system law
    expect(container.querySelector("select")).toBeNull();
    expect(screen.getByRole("link", { name: "Back to One" })).toHaveAttribute(
      "data-voice-control-id",
      "identity_verification_leave",
    );
  });

  it("handles local device file preview and removal without backend calls", () => {
    render(<IdentityVerificationPageClient />);

    const input = screen.getByLabelText("Choose photo ID file");
    const file = new File(["sample-bytes"], "drivers-license.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(input, { target: { files: [file] } });

    expect(screen.getByTestId("kyc-selected-file")).toHaveTextContent("drivers-license.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.queryByTestId("kyc-selected-file")).toBeNull();
  });

  it("switches to Monitoring and unwinds back to Documents via shared shell Back", () => {
    render(<IdentityVerificationPageClient />);

    expect(unwindBackLayer(ROUTES.ONE_IDENTITY_VERIFICATION)).toBe(false);

    fireEvent.click(screen.getByRole("tab", { name: "Monitoring" }));
    expect(screen.getByTestId("kyc-monitoring-panel")).toBeTruthy();
    expect(screen.getByText("No submissions yet")).toBeTruthy();

    let handled = false;
    act(() => {
      handled = unwindBackLayer(ROUTES.ONE_IDENTITY_VERIFICATION);
    });
    expect(handled).toBe(true);
    expect(screen.getByTestId("kyc-photo-id-dropzone")).toBeTruthy();
  });
});
