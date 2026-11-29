import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  OpenEndedAskA2uiView,
  OpenEndedOwnerFulfillmentCard,
} from "@/components/agent/open-ended-fulfillment-card";
import { parseAgentToolResultExperience } from "@/lib/agent/agui-structured-experiences";
import { ONE_A2UI_CATALOG } from "@/lib/a2ui/surface-store";
import { AnswerRequestService } from "@/lib/services/answer-request-service";
import { AuthService } from "@/lib/services/auth-service";

const ASK_SURFACE = {
  version: "1.0",
  createSurface: {
    surfaceId: "ask_schwab_01",
    catalogId: ONE_A2UI_CATALOG,
    components: [
      {
        id: "root",
        component: "SurfaceCard",
        title: "Ask Manish Kumar",
        subtitle: "Send a private request directly to their One chat.",
        capabilityAccent: "ria",
        children: ["format_choice", "bounty_offer", "actions"],
      },
      {
        id: "format_choice",
        component: "SegmentedFilter",
        fieldName: "formatPreference",
        label: "Format needed",
        defaultValue: "pdf",
        options: [
          { value: "pdf", label: "Official PDF" },
          { value: "structured", label: "Live holdings" },
          { value: "either", label: "Either" },
        ],
      },
      {
        id: "bounty_offer",
        component: "CurrencyField",
        fieldName: "offeredAmountUsd",
        label: "Optional offer (USD)",
        currency: "USD",
        defaultAmount: 25,
        min: 0,
        max: 500,
      },
      {
        id: "actions",
        component: "ActionRow",
        align: "end",
        actions: [
          {
            label: "Send to Manish Kumar",
            intent: "confirm_open_ended_request",
            variant: "primary",
          },
        ],
      },
    ],
    dataModel: {},
  },
};

const FULFILLMENT_SURFACE = {
  version: "1.0",
  createSurface: {
    surfaceId: "fulfill_schwab_01",
    catalogId: ONE_A2UI_CATALOG,
    components: [
      {
        id: "root",
        component: "SurfaceCard",
        title: "Choose how to fulfill for Chris Mercer",
        capabilityAccent: "finance",
        children: ["actions"],
      },
      {
        id: "actions",
        component: "ActionRow",
        actions: [
          {
            label: "Fetch PDF in Browser",
            intent: "open_confidential_browser_task",
            variant: "primary",
          },
          {
            label: "Upload PDF",
            intent: "open_statement_upload",
            variant: "outline",
          },
        ],
      },
    ],
    dataModel: {},
  },
};

describe("Golden Journey 1: Advisor-to-Client Open-Ended Statement Fulfillment", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(AuthService, "getIdToken").mockResolvedValue("mock-firebase-token");
  });

  it("parses unmatched propose_information_request into Chris's A2UI ask card and sends owner_deferred", async () => {
    const createSpy = vi
      .spyOn(AnswerRequestService, "create")
      .mockResolvedValue({ requestId: "11111111-1111-4111-8111-111111111111" });

    const parsed = parseAgentToolResultExperience("propose_information_request", {
      status: "nothing_requestable",
      person: {
        displayName: "Manish Kumar",
        personRef: "manish_public_ref_123456",
        profilePath: "/people/manish_public_ref_123456",
      },
      openEndedAsk: {
        personRef: "manish_public_ref_123456",
        displayName: "Manish Kumar",
        question: "Latest Charles Schwab brokerage statements",
        purpose: "Quarterly portfolio review",
        formatPreference: "pdf",
        offeredAmountCents: 2500,
        surface: ASK_SURFACE,
      },
    });

    expect(parsed?.type).toBe("one.open_ended_ask.v1");
    if (!parsed || parsed.type !== "one.open_ended_ask.v1") return;

    const view = render(<OpenEndedAskA2uiView experience={parsed} />);
    expect(view.getByText("Ask Manish Kumar")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Send to Manish Kumar" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(createSpy).toHaveBeenCalledWith(
      "mock-firebase-token",
      "manish_public_ref_123456",
      expect.objectContaining({
        question: "Latest Charles Schwab brokerage statements",
        engagementMode: "owner_deferred",
        formatPreference: "pdf",
        offeredAmountCents: 2500,
      }),
    );

    await waitFor(() => {
      expect(view.getByTestId("compact-activity-receipt")).toBeTruthy();
      expect(view.getByText("Sent to Manish Kumar")).toBeTruthy();
    });
  });

  it("holds Manish's arrival at 0 tokens, unlocks fulfillment on Check with One, and releases a Vault Blob PDF", async () => {
    const reqId = "22222222-2222-4222-8222-222222222222";
    const engageSpy = vi.spyOn(AnswerRequestService, "engage").mockResolvedValue({
      accepted: true,
      requestId: reqId,
      status: "pending_resolution",
      fulfillmentSurface: FULFILLMENT_SURFACE,
    });
    const releaseSpy = vi.spyOn(AnswerRequestService, "releaseVaultBlob").mockResolvedValue({
      requestId: reqId,
      status: "answered",
      amountCents: 0,
      termsDigest: "c".repeat(64),
      vaultBlobRef: {
        fileId: "vault_blob_1",
        fileName: "schwab-nov-2026.pdf",
        sha256: "a".repeat(64),
        bytes: 128,
        institution: "Brokerage",
        scopeLabel: "Brokerage Statements - Vault",
      },
      remindMonthly: true,
      monthlyReminderPrompt: "Remind me monthly to refresh Schwab statement.",
    });

    const onBrowserPrompt = vi.fn();
    const onMonthlyTask = vi.fn();

    const view = render(
      <OpenEndedOwnerFulfillmentCard
        request={{
          requestId: reqId,
          requesterUserId: "chris_uid",
          requesterDisplayName: "Chris Mercer",
          question: "Latest Charles Schwab brokerage statements",
          status: "awaiting_owner_engagement",
          engagementMode: "owner_deferred",
          formatPreference: "pdf",
          offeredAmountCents: 2500,
          remindMonthly: true,
          periodStart: null,
          periodEnd: null,
          resolutionMode: null,
          resolutionSkippedReason: null,
          proposedScopes: [],
        }}
        onLaunchBrowserPrompt={onBrowserPrompt}
        onAddMonthlyTaskPrompt={onMonthlyTask}
      />,
    );

    // Zero-token arrival shows before any engage call
    expect(view.getByText("0 LLM tokens used")).toBeTruthy();
    expect(engageSpy).not.toHaveBeenCalled();

    // Tap "Check with One" -> calls /engage and shows Fulfillment Choice A2UI card
    fireEvent.click(view.getByRole("button", { name: "Check with One" }));
    await waitFor(() => expect(engageSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(view.getByText("Choose how to fulfill for Chris Mercer")).toBeTruthy(),
    );

    // Browser launch path routes cleanly into One Chat
    fireEvent.click(view.getByRole("button", { name: "Fetch PDF in Browser" }));
    expect(onBrowserPrompt).toHaveBeenCalledWith(
      expect.stringContaining("Confidential Sandbox Browser"),
    );

    // Simulate local PDF upload -> verifies SHA-256 and opens Vault Blob Release A2UI card
    const fileInput = view.getByLabelText("Upload brokerage statement PDF") as HTMLInputElement;
    const pdfFile = new File(["%PDF-1.7\nschwab statement"], "schwab-nov-2026.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });

    await waitFor(() =>
      expect(view.getByText("Ready to share with Chris Mercer")).toBeTruthy(),
    );

    // Share free ($0) from encrypted Vault Blob Store
    fireEvent.click(view.getByRole("button", { name: "Share for free ($0)" }));
    await waitFor(() => expect(releaseSpy).toHaveBeenCalledTimes(1));
    expect(releaseSpy).toHaveBeenCalledWith(
      "mock-firebase-token",
      reqId,
      expect.objectContaining({
        releasePriceCents: 0,
        vaultBlobRef: expect.objectContaining({
          fileName: "schwab-nov-2026.pdf",
        }),
      }),
    );

    // Collapses to compact settled receipt with monthly Tasks hook
    await waitFor(() => expect(view.getByTestId("compact-activity-receipt")).toBeTruthy());
    fireEvent.click(view.getByRole("button", { name: "Add monthly reminder" }));
    expect(onMonthlyTask).toHaveBeenCalledWith(
      "Remind me monthly to refresh Schwab statement.",
    );
  });
});
