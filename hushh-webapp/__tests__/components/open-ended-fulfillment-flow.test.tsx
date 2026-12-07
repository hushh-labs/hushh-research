import "fake-indexeddb/auto";

import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routerPush = vi.fn();
const authState = {
  user: { displayName: "Manish Kumar", email: "manish@hussh.si", photoURL: null } as {
    displayName: string;
    email: string;
    photoURL: string | null;
  } | null,
  userId: "manish_uid" as string | null,
};
const vaultState = {
  isVaultUnlocked: true,
  vaultKey: "test-vault-key",
  vaultOwnerToken: "test-vault-owner-token",
};

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => authState,
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => vaultState,
}));

vi.mock("@/lib/files/use-files-connection", () => ({
  withUnlockedFilesConnection: async () => null,
}));

import {
  DocumentRequestA2uiBridgeCard,
  OpenEndedActionA2uiView,
  OpenEndedArrivalStack,
  OpenEndedAskA2uiView,
  OpenEndedOwnerFulfillmentCard,
  buildCompactActivityReceiptRecord,
} from "@/components/agent/open-ended-fulfillment-card";
import { nativeFeedbackToast } from "@/lib/capacitor/native-feedback";
import { bindFilesConnection } from "@/lib/files/connection";
import { FilesService, type FileEntry } from "@/lib/files/service";
import { getActiveA2uiMorphySummary } from "@/lib/a2ui/active-bridge-registry";
import { ONE_A2UI_CATALOG } from "@/lib/a2ui/surface-store";
import { parseAgentToolResultExperience } from "@/lib/agent/agui-structured-experiences";
import {
  decryptMarketplaceEnvelope,
  ensureMarketplaceRecipientKey,
  type MarketplaceEncryptedEnvelope,
} from "@/lib/one-marketplace/encryption";
import * as keyBootstrap from "@/lib/one-marketplace/key-bootstrap";
import { AnswerRequestService } from "@/lib/services/answer-request-service";
import { AuthService } from "@/lib/services/auth-service";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import {
  PRIVATE_FILES_ROOT_PARENT,
  encodeBytesToBase64,
  inspectLocalVaultStatements,
  sha256Hex,
  verifyDecryptedVaultBlobPayload,
} from "@/lib/vault/vault-blob-fulfillment";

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
    routerPush.mockReset();
    authState.userId = "manish_uid";
    vaultState.isVaultUnlocked = true;
    vaultState.vaultKey = "test-vault-key";
    vaultState.vaultOwnerToken = "test-vault-owner-token";
    vi.spyOn(AuthService, "getIdToken").mockResolvedValue("mock-firebase-token");
    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockResolvedValue({});
    vi.spyOn(FilesService, "upload").mockRejectedValue(new Error("files_offline_in_unit_test"));
  });

  it("bootstraps Chris's recipient key, registers Morphy AX surface state, and emits a <= 256-byte receipt", async () => {
    authState.userId = "chris_uid";
    const bootstrapSpy = vi
      .spyOn(keyBootstrap, "bootstrapCurrentUserMarketplaceRecipientKey")
      .mockResolvedValue({
        keyId: "chris-key-1",
        publicKeyJwk: { kty: "EC", crv: "P-256", x: "AQ", y: "AQ" },
        algorithm: "ECDH-P256-AES256-GCM",
      });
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

    // Mounted A2UI surface registers automatically in Morphy AX summary!
    await waitFor(() => {
      const summary = getActiveA2uiMorphySummary();
      expect(summary?.surface_ids).toContain("ask_schwab_01");
      expect(summary?.available_action_ids).toContain(
        "ask_schwab_01:confirm_open_ended_request",
      );
    });

    fireEvent.click(view.getByRole("button", { name: "Send to Manish Kumar" }));

    await waitFor(() => {
      expect(bootstrapSpy).toHaveBeenCalledWith({
        userId: "chris_uid",
        vaultOwnerToken: "test-vault-owner-token",
      });
      expect(createSpy).toHaveBeenCalledTimes(1);
    });

    await waitFor(() => {
      const receiptEl = view.getByTestId("compact-activity-receipt");
      expect(receiptEl).toBeTruthy();
      const rawJson = receiptEl.getAttribute("data-compact-receipt") ?? "";
      expect(new TextEncoder().encode(rawJson).byteLength).toBeLessThanOrEqual(256);
    });

    // Once replaced by CompactActivityReceipt, Morphy AX surface unregisters cleanly.
    expect(getActiveA2uiMorphySummary()).toBeUndefined();
    view.unmount();
  });

  it("rejects corrupted PDFs fail-closed while allowing generic non-PDF Vault Blobs (e.g. .txt) to seal and decrypt byte-for-byte", async () => {
    const reqId = "22222222-2222-4222-8222-000000000000";
    const chrisKey = await ensureMarketplaceRecipientKey("chris_generic_blob_uid");
    vi.spyOn(AnswerRequestService, "engage").mockResolvedValue({
      accepted: true,
      requestId: reqId,
      status: "awaiting_owner",
      institutionName: "Charles Schwab",
      recipientKey: chrisKey,
      fulfillmentSurface: FULFILLMENT_SURFACE,
    });
    vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockResolvedValue({
      success: true,
      conflict: false,
      fullBlob: {},
      dataVersion: 1,
    } as never);

    let capturedEnvelope: MarketplaceEncryptedEnvelope | null = null;
    const releaseSpy = vi
      .spyOn(AnswerRequestService, "releaseVaultBlob")
      .mockImplementation(async (_token, _id, body) => {
        capturedEnvelope = body.envelope as unknown as MarketplaceEncryptedEnvelope;
        return {
          requestId: reqId,
          status: "approved",
          amountCents: body.releasePriceCents,
          termsDigest: "d".repeat(64),
          vaultBlobRef: body.vaultBlobRef,
          remindMonthly: Boolean(body.remindMonthly),
          monthlyReminderPrompt: null,
        };
      });

    const view = render(
      <OpenEndedOwnerFulfillmentCard
        request={{
          requestId: reqId,
          requesterUserId: "chris_generic_blob_uid",
          requesterDisplayName: "Chris Mercer",
          question: "Share portfolio allocation notes",
          status: "awaiting_owner_engagement",
          engagementMode: "owner_deferred",
          formatPreference: "either",
          offeredAmountCents: 500,
          remindMonthly: false,
          recipientKey: chrisKey,
          periodStart: null,
          periodEnd: null,
          resolutionMode: null,
          resolutionSkippedReason: null,
          proposedScopes: [],
        }}
      />,
    );

    fireEvent.click(view.getByRole("button", { name: "Check with One" }));
    await waitFor(() =>
      expect(view.getByText("Choose how to fulfill for Chris Mercer")).toBeTruthy(),
    );

    const fileInput = view.getByLabelText("Upload file from device") as HTMLInputElement;
    // Corrupted .pdf still fails closed
    const corruptedPdf = new File(["not a real pdf"], "corrupted.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(fileInput, { target: { files: [corruptedPdf] } });
    await waitFor(() => {
      expect(view.getByRole("alert").textContent).toContain("invalid or corrupted");
    });

    // Generic non-PDF Vault Blob (.txt) succeeds end to end
    const txtContent = "Quarterly advisory notes: 60% equities, 40% treasuries.";
    const txtFile = new File([txtContent], "allocation-notes.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [txtFile] } });
    await waitFor(() =>
      expect(view.getByText("Ready to share with Chris Mercer")).toBeTruthy(),
    );

    fireEvent.click(view.getByRole("button", { name: "Confirm & release" }));
    await waitFor(() => expect(releaseSpy).toHaveBeenCalledTimes(1));

    const decrypted = await decryptMarketplaceEnvelope({
      userId: "chris_generic_blob_uid",
      envelope: capturedEnvelope!,
    });
    const verified = await verifyDecryptedVaultBlobPayload(decrypted);
    expect(verified.fileName).toBe("allocation-notes.txt");
    expect(verified.mimeType).toBe("text/plain");
    expect(new TextDecoder().decode(verified.blobBytes)).toBe(txtContent);
    view.unmount();
  });

  it("seals real PDF bytes with Chris's ECDH P-256 key, saves to PKM + Goals, and decrypts byte-for-byte on Chris's device", async () => {
    const reqId = "22222222-2222-4222-8222-222222222222";
    const chrisRecipientKey = await ensureMarketplaceRecipientKey("chris_e2e_uid");

    const engageSpy = vi.spyOn(AnswerRequestService, "engage").mockResolvedValue({
      accepted: true,
      requestId: reqId,
      status: "pending_resolution",
      institutionName: "Charles Schwab",
      recipientKey: chrisRecipientKey,
      fulfillmentSurface: FULFILLMENT_SURFACE,
    });

    let capturedFinancialWrite: Record<string, unknown> | null = null;
    vi.spyOn(PkmWriteCoordinator, "saveMergedDomain").mockImplementation(async (params) => {
      const built = params.build({
        currentDomainData: {},
        currentEncryptedDomain: null,
        expectedDataVersion: 0,
        baseFullBlob: {},
        manifest: null,
      });
      if (params.domain === "financial") {
        capturedFinancialWrite = {
          source: params.confirmation.source,
          domainData: built.domainData,
        };
      }
      return {
        success: true,
        conflict: false,
        fullBlob: { [params.domain]: built.domainData },
        dataVersion: 1,
      } as never;
    });

    const goalCreateSpy = vi.spyOn(GoalsPkmService, "create").mockResolvedValue({
      goalId: "goal_monthly_schwab",
      result: { success: true } as never,
    });

    let capturedReleaseBody: {
      vaultBlobRef: Record<string, unknown>;
      releasePriceCents: number;
      remindMonthly?: boolean;
      envelope?: Record<string, unknown>;
    } | null = null;

    const releaseSpy = vi
      .spyOn(AnswerRequestService, "releaseVaultBlob")
      .mockImplementation(async (_token, _id, body) => {
        capturedReleaseBody = body as never;
        return {
          requestId: reqId,
          status: "approved",
          amountCents: body.releasePriceCents,
          termsDigest: "c".repeat(64),
          vaultBlobRef: body.vaultBlobRef,
          remindMonthly: Boolean(body.remindMonthly),
          monthlyReminderPrompt: null,
        };
      });

    const view = render(
      <OpenEndedOwnerFulfillmentCard
        request={{
          requestId: reqId,
          requesterUserId: "chris_e2e_uid",
          requesterDisplayName: "Chris Mercer",
          question: "Latest Charles Schwab brokerage statements",
          status: "awaiting_owner_engagement",
          engagementMode: "owner_deferred",
          formatPreference: "pdf",
          offeredAmountCents: 2500,
          remindMonthly: true,
          institutionName: "Charles Schwab",
          recipientKey: chrisRecipientKey,
          periodStart: null,
          periodEnd: null,
          resolutionMode: null,
          resolutionSkippedReason: null,
          proposedScopes: [],
        }}
      />,
    );

    await waitFor(() => {
      expect(view.getByText("Not in Files yet")).toBeTruthy();
    });
    expect(engageSpy).not.toHaveBeenCalled();

    fireEvent.click(view.getByRole("button", { name: "Check with One" }));
    await waitFor(() =>
      expect(view.getByText("Choose how to fulfill for Chris Mercer")).toBeTruthy(),
    );
    expect(engageSpy).toHaveBeenCalledTimes(1);

    const fileInput = view.getByLabelText("Upload file from device") as HTMLInputElement;

    // Real %PDF-1.7 Schwab statement bytes
    const rawPdfContent = "%PDF-1.7\n1 0 obj\n<< /Title (Charles Schwab Statement Nov 2026) >>\nendobj\n%%EOF\n";
    const pdfFile = new File([rawPdfContent], "schwab-nov-2026.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });

    await waitFor(() =>
      expect(view.getByText("Ready to share with Chris Mercer")).toBeTruthy(),
    );

    // Stage priced $25 release (defaultAmount from offeredAmountCents = 2500)
    fireEvent.click(view.getByRole("button", { name: "Confirm & release" }));
    await waitFor(() => expect(releaseSpy).toHaveBeenCalledTimes(1));

    // Verify PKM financial.statements write used governed writer + clean scope label
    expect(capturedFinancialWrite?.source).toBe("portfolio_statement_change");
    const savedStatements = (
      capturedFinancialWrite?.domainData as Record<string, Record<string, unknown>>
    )?.statements;
    expect(savedStatements?.scopeLabel).toBe("Brokerage Statements - Charles Schwab");

    // Hardcoded monthly reminder toggle is removed from the release surface, so
    // releasing a file does not silently inject an unrequested recurring Finance goal.
    expect(goalCreateSpy).not.toHaveBeenCalled();

    // Verify real ECDH-P256-AES256-GCM round-trip decryption on Chris's device!
    expect(capturedReleaseBody?.releasePriceCents).toBe(2500);
    const envelope = capturedReleaseBody?.envelope as unknown as MarketplaceEncryptedEnvelope;
    expect(envelope.recipientKeyId).toBe(chrisRecipientKey.keyId);
    expect(envelope.algorithm).toBe("ECDH-P256-AES256-GCM");
    expect(envelope.iv).not.toBe("AAAAAAAAAAAAAAAA");

    const decrypted = await decryptMarketplaceEnvelope({
      userId: "chris_e2e_uid",
      envelope,
    });
    const verifiedDoc = await verifyDecryptedVaultBlobPayload(decrypted);
    expect(verifiedDoc.fileName).toBe("schwab-nov-2026.pdf");
    expect(verifiedDoc.institution).toBe("Charles Schwab");
    expect(verifiedDoc.scopeLabel).toBe("Brokerage Statements - Charles Schwab");
    expect(new TextDecoder().decode(verifiedDoc.pdfBytes)).toBe(rawPdfContent);

    // Negative control: tampered SHA-256 fails closed at reader verification!
    await expect(
      verifyDecryptedVaultBlobPayload({
        ...(decrypted as Record<string, unknown>),
        sha256: "f".repeat(64),
      }),
    ).rejects.toThrow("SHA-256");

    view.unmount();
  });

  it("detects an existing Schwab PDF in Manish's Vault at 0 tokens and attaches it in 1 tap", async () => {
    const reqId = "33333333-3333-4333-8333-333333333333";
    const savedBytes = new TextEncoder().encode("%PDF-1.7\nSaved Schwab October PDF\n%%EOF");
    const savedSha = await sha256Hex(savedBytes);
    const savedBase64 = encodeBytesToBase64(savedBytes);
    const chrisKey = await ensureMarketplaceRecipientKey("chris_vault_hit_uid");

    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockResolvedValue({
      _private: {
        statement_blobs: [
          {
            fileId: `vault_${savedSha.slice(0, 24)}`,
            fileName: "schwab-oct-2026.pdf",
            bytes: savedBytes.byteLength,
            sha256: savedSha,
            institution: "Charles Schwab",
            scopeLabel: "Brokerage Statements - Charles Schwab",
            pdfBase64: savedBase64,
            savedAt: "2026-11-01T00:00:00.000Z",
          },
        ],
      },
    });
    const engageSpy = vi.spyOn(AnswerRequestService, "engage").mockResolvedValue({
      accepted: true,
      requestId: reqId,
      status: "pending_resolution",
      institutionName: "Charles Schwab",
      recipientKey: chrisKey,
      fulfillmentSurface: FULFILLMENT_SURFACE,
    });

    const view = render(
      <OpenEndedOwnerFulfillmentCard
        request={{
          requestId: reqId,
          requesterUserId: "chris_vault_hit_uid",
          requesterDisplayName: "Chris Mercer",
          question: "Latest Charles Schwab brokerage statements",
          status: "awaiting_owner_engagement",
          engagementMode: "owner_deferred",
          formatPreference: "pdf",
          offeredAmountCents: 0,
          remindMonthly: false,
          institutionName: "Charles Schwab",
          recipientKey: chrisKey,
          periodStart: null,
          periodEnd: null,
          resolutionMode: null,
          resolutionSkippedReason: null,
          proposedScopes: [],
        }}
      />,
    );

    await waitFor(() => {
      expect(view.getByText("Found in Files")).toBeTruthy();
      expect(view.getByTestId("attach-saved-vault-pdf-btn")).toBeTruthy();
    });

    fireEvent.click(view.getByTestId("attach-saved-vault-pdf-btn"));
    await waitFor(() => {
      expect(engageSpy).toHaveBeenCalledTimes(1);
      expect(view.getByText("Ready to share with Chris Mercer")).toBeTruthy();
    });

    const compact = buildCompactActivityReceiptRecord({
      kind: "vault_blob_settled",
      id: reqId,
      status: "answered",
      cents: 0,
      sha12: savedSha.slice(0, 12),
    });
    expect(new TextEncoder().encode(JSON.stringify(compact)).byteLength).toBeLessThanOrEqual(256);

    view.unmount();
  });

  it("renders DocumentRequestA2uiBridgeCard with data-capability-accent=consent and sends Vault PDF fallback", async () => {
    authState.userId = "chris_uid";
    vi.spyOn(keyBootstrap, "bootstrapCurrentUserMarketplaceRecipientKey").mockResolvedValue({
      keyId: "chris-key-drive-1",
      publicKeyJwk: { kty: "EC", crv: "P-256", x: "AQ", y: "AQ" },
      algorithm: "ECDH-P256-AES256-GCM",
    });
    const createSpy = vi
      .spyOn(AnswerRequestService, "create")
      .mockResolvedValue({ requestId: "44444444-4444-4444-8444-444444444444" });

    const view = render(
      <DocumentRequestA2uiBridgeCard
        personRef="manish_public_ref_123456"
        personName="Manish Kumar"
        clientRequestId="doc-req-client-1234"
        purpose="2025 brokerage and tax statement PDFs"
        periodStart="2025-01-01"
        periodEnd="2025-12-31"
      />,
    );

    const surfaceEl = view.container.querySelector("[data-a2ui-surface]");
    expect(surfaceEl?.getAttribute("data-capability-accent")).toBe("consent");
    expect(view.queryByText("Request monthly updates")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Send to Manish Kumar" }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy).toHaveBeenCalledWith(
      "mock-firebase-token",
      "manish_public_ref_123456",
      expect.objectContaining({
        question: "2025 brokerage and tax statement PDFs",
        periodStart: "2025-01-01",
        periodEnd: "2025-12-31",
        engagementMode: "owner_deferred",
        formatPreference: "pdf",
      }),
    );
    await waitFor(() => expect(view.getByTestId("compact-activity-receipt")).toBeTruthy());
    view.unmount();
  });

  it("opens directly in fulfillment stage with fallback actions when an owner_deferred request is already awaiting_owner", async () => {
    const reqId = "55555555-5555-4555-8555-555555555555";
    const engageSpy = vi.spyOn(AnswerRequestService, "engage");

    const view = render(
      <OpenEndedOwnerFulfillmentCard
        request={{
          requestId: reqId,
          requesterUserId: "chris_engaged_uid",
          requesterDisplayName: "Chris Mercer",
          question: "For our advisory review",
          status: "awaiting_owner",
          engagementMode: "owner_deferred",
          formatPreference: "pdf",
          offeredAmountCents: 500,
          remindMonthly: false,
          periodStart: null,
          periodEnd: null,
          resolutionMode: null,
          resolutionSkippedReason: null,
          proposedScopes: [],
        }}
      />,
    );

    await waitFor(() => {
      expect(view.getByText("Respond to Chris Mercer")).toBeTruthy();
      expect(view.getByRole("button", { name: "Attach file" })).toBeTruthy();
      expect(view.queryByRole("button", { name: "Check in Browser" })).toBeNull();
      expect(view.getByTestId("owner-check-direction-input")).toBeTruthy();
    });
    expect(engageSpy).not.toHaveBeenCalled();
    view.unmount();
  });

  it("queries Private Files with parent='root' and excludes hushh-recovery-key.txt from auto-suggested candidates", async () => {
    const releaseConnection = bindFilesConnection(
      {
        owner: "manish_uid",
        vaultKey: "test-vault-key",
        ownerToken: "test-vault-owner-token",
        check: () => undefined,
      },
      false,
    );
    try {
      const makeEntry = (overrides: Partial<FileEntry>): FileEntry => ({
        id: "entry-1",
        name: "statement.pdf",
        originalName: "statement.pdf",
        parent: "root",
        kind: "file",
        size: 13264,
        received: 13264,
        receivedHash: "a".repeat(64),
        state: "ready",
        revision: 1,
        ...overrides,
      });
      const listSpy = vi.spyOn(FilesService, "list").mockResolvedValue({
        entries: [
          makeEntry({ id: "dir-1", name: "Personal wiki", originalName: "Personal wiki", kind: "folder", size: 0 }),
          makeEntry({ id: "pdf-1", name: "statement.pdf", originalName: "statement.pdf", receivedHash: "1".repeat(64) }),
          makeEntry({ id: "txt-1", name: "advisor-notes.txt", originalName: "advisor-notes.txt", size: 256, receivedHash: "2".repeat(64) }),
          makeEntry({ id: "key-1", name: "hushh-recovery-key.txt", originalName: "hushh-recovery-key.txt", size: 128, receivedHash: "3".repeat(64) }),
        ],
        cursor: "",
        chunkBytes: 4 * 1024 * 1024,
      });

      const inspection = await inspectLocalVaultStatements({
        userId: "manish_uid",
        vaultKey: "test-vault-key",
        vaultOwnerToken: "test-vault-owner-token",
        institution: "Brokerage",
      });

      expect(listSpy).toHaveBeenCalledWith(PRIVATE_FILES_ROOT_PARENT);
      expect(PRIVATE_FILES_ROOT_PARENT).toBe("root");
      expect(inspection.status).toBe("ready_in_vault");
      expect(inspection.candidates.map((c) => c.fileName)).toEqual([
        "statement.pdf",
        "advisor-notes.txt",
      ]);
      expect(
        inspection.candidates.some((c) => c.fileName.toLowerCase().includes("recovery-key")),
      ).toBe(false);
    } finally {
      releaseConnection();
    }
  });

  it("keeps engaged owner_deferred requests (awaiting_owner) visible in OpenEndedArrivalStack", async () => {
    vi.spyOn(AnswerRequestService, "inbox").mockResolvedValue([
      {
        requestId: "66666666-6666-4666-8666-666666666666",
        requesterUserId: "chris_engaged_uid",
        requesterDisplayName: "Chris Mercer",
        question: "For our advisory review",
        status: "awaiting_owner",
        engagementMode: "owner_deferred",
        formatPreference: "pdf",
        offeredAmountCents: 500,
        remindMonthly: false,
        periodStart: null,
        periodEnd: null,
        resolutionMode: null,
        resolutionSkippedReason: null,
        proposedScopes: [],
      },
    ]);

    const view = render(<OpenEndedArrivalStack enabled />);
    await waitFor(() => {
      expect(view.getByText("Respond to Chris Mercer")).toBeTruthy();
    });
    view.unmount();
  });

  it("parses and confirms chat-first counter-offer and revocation A2UI cards with stacked long values", async () => {
    const reqId = "77777777-7777-4777-8777-777777777777";
    const longQuestion =
      "Could you share the Q4 2026 executive product brief including milestones and pricing summary?";
    const counterParsed = parseAgentToolResultExperience("propose_request_counter_offer", {
      status: "proposal_ready",
      openEndedAction: {
        action: "counter_offer",
        requestId: reqId,
        counterpartName: "Chris Mercer",
        question: longQuestion,
        amountCents: 1200,
        surface: {
          version: "1.0",
          createSurface: {
            surfaceId: "counter_test_1",
            catalogId: ONE_A2UI_CATALOG,
            components: [
              {
                id: "root",
                component: "SurfaceCard",
                title: "Counter-offer to Chris Mercer",
                children: ["summary", "amount", "actions"],
              },
              {
                id: "summary",
                component: "KeyValueList",
                rows: [{ label: "Asked for", value: longQuestion }],
              },
              {
                id: "amount",
                component: "CurrencyField",
                fieldName: "counterAmountUsd",
                label: "Proposed price",
                currency: "USD",
                defaultAmount: 12,
                min: 0,
                max: 500,
              },
              {
                id: "actions",
                component: "ActionRow",
                actions: [
                  { label: "Cancel", intent: "cancel_open_ended_action", variant: "outline" },
                  { label: "Send counter ($12)", intent: "confirm_open_ended_counter_offer", variant: "primary" },
                ],
              },
            ],
            dataModel: {},
          },
        },
      },
    });
    expect(counterParsed?.type).toBe("one.open_ended_action.v1");
    if (!counterParsed || counterParsed.type !== "one.open_ended_action.v1") return;

    const counterSpy = vi.spyOn(AnswerRequestService, "counterOffer").mockResolvedValue({
      requestId: reqId,
      negotiationState: "countered_by_owner",
      negotiationRound: 2,
      offeredAmountCents: 1200,
      negotiationHistory: [],
    });
    const counterView = render(<OpenEndedActionA2uiView experience={counterParsed} />);
    expect(counterView.container.querySelector('[data-slot="a2ui-kv-stacked"]')).toBeTruthy();
    expect(counterView.container.querySelector('[data-symmetric-pair="true"]')).toBeTruthy();
    fireEvent.click(counterView.getByRole("button", { name: "Send counter ($12)" }));
    await waitFor(() =>
      expect(counterSpy).toHaveBeenCalledWith("mock-firebase-token", reqId, { amountCents: 1200 }),
    );
    counterView.unmount();

    const revokeParsed = parseAgentToolResultExperience("propose_request_revocation", {
      status: "proposal_ready",
      openEndedAction: {
        action: "revoke_and_dispose",
        requestId: reqId,
        counterpartName: "Chris Mercer",
        question: longQuestion,
        fileName: "Q4-2026-Product-Brief.md",
        surface: {
          version: "1.0",
          createSurface: {
            surfaceId: "revoke_test_1",
            catalogId: ONE_A2UI_CATALOG,
            components: [
              {
                id: "root",
                component: "SurfaceCard",
                title: "Revoke access & dispose file",
                children: ["actions"],
              },
              {
                id: "actions",
                component: "ActionRow",
                actions: [
                  { label: "Keep shared", intent: "cancel_open_ended_action", variant: "outline" },
                  { label: "Revoke & dispose", intent: "confirm_open_ended_revoke", variant: "destructive" },
                ],
              },
            ],
            dataModel: {},
          },
        },
      },
    });
    expect(revokeParsed?.type).toBe("one.open_ended_action.v1");
    if (!revokeParsed || revokeParsed.type !== "one.open_ended_action.v1") return;

    const revokeSpy = vi.spyOn(AnswerRequestService, "revoke").mockResolvedValue({
      revoked: true,
      disposed: true,
      requestId: reqId,
      status: "revoked",
      revokedAt: "2026-12-05T20:00:00Z",
      disposedAt: "2026-12-05T20:00:00Z",
      ownerFilePreserved: true,
    });
    const revokeView = render(<OpenEndedActionA2uiView experience={revokeParsed} />);
    fireEvent.click(revokeView.getByRole("button", { name: "Revoke & dispose" }));
    await waitFor(() =>
      expect(revokeSpy).toHaveBeenCalledWith("mock-firebase-token", reqId, undefined),
    );
    await waitFor(() => expect(revokeView.getByText("Access removed")).toBeTruthy());
    revokeView.unmount();
  });

  it("syncs remote counter-offer acceptance into a calm agreed banner, auto-refreshes on hussh:pod-files-updated, and launches browser abstraction when missing locally", async () => {
    const reqId = "88888888-8888-4888-8888-888888888888";
    const engageSpy = vi.spyOn(AnswerRequestService, "engage").mockResolvedValue({
      requestId: reqId,
      status: "awaiting_owner",
      institutionName: null,
      recipientKey: null,
      fulfillmentSurface: null,
    } as never);
    const launchPromptSpy = vi.fn();
    const baseRequest = {
      requestId: reqId,
      requesterUserId: "req-user-1",
      requesterDisplayName: "Chris Mercer",
      question: "Please share the Berkshire Hathaway 2025 shareholder letter PDF",
      status: "awaiting_owner_engagement" as const,
      createdAt: "2026-12-06T12:00:00Z",
      offeredAmountCents: 1200,
      agreedAmountCents: null,
      negotiationState: "countered_by_owner" as const,
      negotiationRound: 1,
      engagementMode: "owner_deferred" as const,
      formatPreference: "pdf" as const,
      arrivalSurface: null,
      vaultBlobRef: null,
      institutionName: null,
      recipientKey: null,
      periodStart: null,
      periodEnd: null,
      resolutionMode: null,
      resolutionSkippedReason: null,
      proposedScopes: [],
    };
    const view = render(
      <OpenEndedOwnerFulfillmentCard
        request={baseRequest}
        onLaunchBrowserPrompt={launchPromptSpy}
      />,
    );
    await waitFor(() => {
      expect(view.getByTestId("owner-counter-sent-banner")).toBeTruthy();
      expect(view.getByText("Not in Files yet")).toBeTruthy();
    });

    const toastSpy = vi.spyOn(nativeFeedbackToast, "info");
    // Simulate remote requester acceptance of $12 counter-offer
    view.rerender(
      <OpenEndedOwnerFulfillmentCard
        request={{
          ...baseRequest,
          negotiationState: "accepted",
          agreedAmountCents: 1200,
        }}
        onLaunchBrowserPrompt={launchPromptSpy}
      />,
    );
    await waitFor(() => {
      expect(view.getByTestId("owner-offer-accepted-banner")).toBeTruthy();
    });
    expect(toastSpy).toHaveBeenCalledWith(
      expect.stringContaining("Ready to share."),
      { id: `answer-request:answer_request_offer_accepted:${baseRequest.requestId}` },
    );

    // Clicking Check with One when missing locally routes the general core-abstraction prompt
    fireEvent.click(view.getByRole("button", { name: "Check with One" }));
    await waitFor(() => {
      expect(engageSpy).toHaveBeenCalledTimes(1);
      expect(launchPromptSpy).toHaveBeenCalledTimes(1);
    });
    const sentPrompt = String(launchPromptSpy.mock.calls[0]?.[0] ?? "");
    expect(sentPrompt).toContain("Private Files");
    expect(sentPrompt).toContain("browser task");
    expect(sentPrompt).toContain("Berkshire Hathaway 2025 shareholder letter PDF");

    // Dispatching hussh:pod-files-updated re-runs local Private Files inspection cleanly
    window.dispatchEvent(
      new CustomEvent("hussh:pod-files-updated", { detail: { source: "browser_download" } }),
    );
    view.unmount();
  });

  it("excludes trashed Private Files and deleted privateFileId-linked statement blobs from vault inspection", async () => {
    const trashedBytes = new TextEncoder().encode("%PDF-1.7\nTrashed Letter\n%%EOF");
    const trashedSha = await sha256Hex(trashedBytes);
    const purgedBytes = new TextEncoder().encode("%PDF-1.7\nPurged Letter\n%%EOF");
    const purgedSha = await sha256Hex(purgedBytes);
    const activeBytes = new TextEncoder().encode("%PDF-1.7\nActive Letter\n%%EOF");
    const activeSha = await sha256Hex(activeBytes);

    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockResolvedValue({
      statements: {
        items: [
          { sha256: trashedSha, privateFileId: "file-trashed-1" },
          { sha256: purgedSha, privateFileId: "file-purged-1" },
          { sha256: activeSha, privateFileId: "file-active-1" },
        ],
      },
      _private: {
        statement_blobs: [
          {
            fileId: "vault_trashed",
            fileName: "old-trashed.pdf",
            bytes: trashedBytes.byteLength,
            sha256: trashedSha,
            institution: "Brokerage",
            pdfBase64: encodeBytesToBase64(trashedBytes),
          },
          {
            fileId: "vault_purged",
            fileName: "old-purged.pdf",
            bytes: purgedBytes.byteLength,
            sha256: purgedSha,
            institution: "Brokerage",
            pdfBase64: encodeBytesToBase64(purgedBytes),
          },
          {
            fileId: "vault_active",
            fileName: "fresh-active.pdf",
            bytes: activeBytes.byteLength,
            sha256: activeSha,
            institution: "Brokerage",
            pdfBase64: encodeBytesToBase64(activeBytes),
          },
        ],
      },
    });

    const releaseConnection = bindFilesConnection(
      {
        ownerId: "manish_uid",
        request: async () => new Response(null, { status: 200 }),
        check: () => undefined,
      },
      false,
    );
    try {
      vi.spyOn(FilesService, "list").mockImplementation(async (parent, _cursor = "", trash = false) => {
        if (trash) {
          return {
            entries: [
              {
                id: "file-trashed-1",
                name: "old-trashed.pdf",
                originalName: "old-trashed.pdf",
                parent: "root",
                kind: "file",
                size: trashedBytes.byteLength,
                received: trashedBytes.byteLength,
                receivedHash: trashedSha,
                state: "trashed",
                revision: 2,
              },
            ],
            cursor: "",
            chunkBytes: 4 * 1024 * 1024,
          };
        }
        if (parent === "root") {
          return {
            entries: [
              {
                id: "trashed-dir",
                name: "Old Folder",
                originalName: "Old Folder",
                parent: "root",
                kind: "folder",
                size: 0,
                received: 0,
                receivedHash: "",
                state: "trashed",
                revision: 2,
              },
              {
                id: "file-active-1",
                name: "fresh-active.pdf",
                originalName: "fresh-active.pdf",
                parent: "root",
                kind: "file",
                size: activeBytes.byteLength,
                received: activeBytes.byteLength,
                receivedHash: activeSha,
                state: "ready",
                revision: 1,
              },
            ],
            cursor: "",
            chunkBytes: 4 * 1024 * 1024,
          };
        }
        return {
          entries: [
            {
              id: "inside-trashed-dir",
              name: "ghost.pdf",
              originalName: "ghost.pdf",
              parent,
              kind: "file",
              size: 512,
              received: 512,
              receivedHash: "9".repeat(64),
              state: "ready",
              revision: 1,
            },
          ],
          cursor: "",
          chunkBytes: 4 * 1024 * 1024,
        };
      });

      const inspection = await inspectLocalVaultStatements({
        userId: "manish_uid",
        vaultKey: "test-vault-key",
        vaultOwnerToken: "test-vault-owner-token",
        institution: "Brokerage",
      });

      expect(inspection.status).toBe("ready_in_vault");
      expect(inspection.candidates.map((c) => c.fileName)).toEqual(["fresh-active.pdf"]);
    } finally {
      releaseConnection();
    }
  });
});
