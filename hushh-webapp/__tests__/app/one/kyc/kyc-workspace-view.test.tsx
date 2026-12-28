import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  owner: { userId: "owner-1", generation: 1 },
  status: {
    status: "verified",
    errorCode: null,
    verifiedAt: "2026-12-27T12:00:00Z",
  } as {
    status: string;
    errorCode?: string | null;
    verifiedAt?: string | null;
    failure_code?: string | null;
    failure_category?: string | null;
    user_summary?: string | null;
    recovery_action?: string | null;
    retryable?: boolean;
    can_resume_existing_session?: boolean;
  },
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

  it("renders user_summary, recovery_action, and retry button for retryable failures", () => {
    fixture.status = {
      status: "requires_input",
      errorCode: "document_expired",
      verifiedAt: null,
      failure_code: "document_expired",
      failure_category: "document",
      user_summary: "The ID has expired.",
      recovery_action: "Use a current, unexpired U.S. photo ID.",
      retryable: true,
      can_resume_existing_session: true,
    };

    render(<IdentityVerificationPageClient />);

    expect(screen.getByRole("heading", { name: "Try verification again" })).toBeTruthy();
    expect(screen.getByText("The ID has expired.")).toBeTruthy();
    expect(screen.getByTestId("kyc-recovery-guidance")).toHaveTextContent(
      "Use a current, unexpired U.S. photo ID.",
    );
    const retryButton = screen.getByRole("button", { name: "Try again on Stripe" });
    expect(retryButton).toHaveAttribute("data-ui-action-size", "flow");
    expect(retryButton).toHaveAttribute("data-voice-control-id", "identity_verification_continue");
  });

  it("blocks retries cleanly and shows recovery guidance when retryable is false", () => {
    fixture.status = {
      status: "requires_input",
      errorCode: "under_supported_age",
      verifiedAt: null,
      failure_code: "under_supported_age",
      failure_category: "eligibility",
      user_summary: "The age requirement was not met.",
      recovery_action: "Contact support if you think this is incorrect.",
      retryable: false,
      can_resume_existing_session: false,
    };

    render(<IdentityVerificationPageClient />);

    expect(screen.getByRole("heading", { name: "Verification paused" })).toBeTruthy();
    expect(screen.getByText("The age requirement was not met.")).toBeTruthy();
    expect(screen.getByTestId("kyc-recovery-guidance")).toHaveTextContent(
      "Contact support if you think this is incorrect.",
    );
    expect(screen.queryByRole("button", { name: "Try again on Stripe" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume on Stripe" })).toBeNull();
    expect(screen.getByRole("link", { name: "Back to One" })).toHaveAttribute(
      "data-ui-action-size",
      "flow",
    );
    expect(screen.getByRole("button", { name: "Check status" })).toHaveAttribute(
      "data-voice-control-id",
      "identity_verification_check_status",
    );
  });

  it("does not manufacture retry permission for legacy error responses normalized to retryable false", () => {
    fixture.status = {
      status: "requires_input",
      errorCode: "document_expired",
      verifiedAt: null,
      failure_code: null,
      failure_category: null,
      user_summary: null,
      recovery_action: null,
      retryable: false,
      can_resume_existing_session: false,
    };

    render(<IdentityVerificationPageClient />);

    expect(screen.getByRole("heading", { name: "Verification paused" })).toBeTruthy();
    expect(screen.getByTestId("kyc-recovery-guidance")).toHaveTextContent(
      "Use a current, unexpired U.S. ID.",
    );
    expect(screen.queryByRole("button", { name: "Try again on Stripe" })).toBeNull();
  });
});
