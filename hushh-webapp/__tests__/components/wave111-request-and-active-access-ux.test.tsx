import "fake-indexeddb/auto";

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routerPush = vi.fn();
const showMemorySavedMock = vi.fn();
const appendMarkdownMemoryFactsMock = vi.fn();
const loadMarkdownMemoryMock = vi.fn();

const authState = {
  user: {
    displayName: "Kushal Trivedi",
    email: "kushal@hussh.si",
    photoURL: null,
  } as {
    displayName: string;
    email: string;
    photoURL: string | null;
  } | null,
  userId: "owner_uid_wave111" as string | null,
};

const vaultState = {
  isVaultUnlocked: true,
  vaultKey: "test-vault-key-wave111",
  vaultOwnerToken: "test-vault-owner-token-wave111",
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

vi.mock("@/lib/agent/memory-save-receipt", () => ({
  showMemorySaved: (...args: unknown[]) => showMemorySavedMock(...args),
}));

vi.mock("@/lib/pkm/markdown-memory", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/pkm/markdown-memory")>();
  return {
    ...actual,
    appendMarkdownMemoryFacts: (...args: unknown[]) =>
      appendMarkdownMemoryFactsMock(...args),
    loadMarkdownMemory: (...args: unknown[]) =>
      loadMarkdownMemoryMock(...args),
  };
});

import { OpenEndedOwnerFulfillmentCard } from "@/components/agent/open-ended-fulfillment-card";
import { AnswerRequestCard } from "@/components/consent/answer-request-card";
import { ONE_A2UI_CATALOG } from "@/lib/a2ui/surface-store";
import {
  decryptMarketplaceEnvelope,
  ensureMarketplaceRecipientKey,
  type MarketplaceEncryptedEnvelope,
} from "@/lib/one-marketplace/encryption";
import { formatManualAnswerMemoryFact } from "@/lib/pkm/remember-manual-answer";
import { AnswerRequestService } from "@/lib/services/answer-request-service";
import { AuthService } from "@/lib/services/auth-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { verifyDecryptedUnifiedReplyPayload } from "@/lib/vault/vault-blob-fulfillment";

const REQ_ID = "aaaaaaaa-1111-4111-8111-111111111111";

function buildArrivalSurface(requesterName: string, question: string) {
  return {
    version: "1.0",
    createSurface: {
      surfaceId: "incoming_wave111",
      catalogId: ONE_A2UI_CATALOG,
      components: [
        {
          id: "root",
          component: "SurfaceCard",
          title: `Request from ${requesterName}`,
          subtitle: "Tap Check with One to inspect your files, or reply directly.",
          capabilityAccent: "consent",
          children: ["requester", "badges", "details", "actions"],
        },
        {
          id: "requester",
          component: "PersonBadge",
          name: requesterName,
          subtitle: "Active connection",
          initials: "MK",
          roleLabel: "Connection",
        },
        {
          id: "badges",
          component: "SectionStack",
          direction: "horizontal",
          gap: "tight",
          children: ["bounty_badge"],
        },
        {
          id: "bounty_badge",
          component: "StatusBadge",
          label: "No fee",
          semanticRole: "neutral",
        },
        {
          id: "details",
          component: "KeyValueList",
          rows: [{ label: "Asked for", value: question }],
        },
        {
          id: "actions",
          component: "ActionRow",
          align: "end",
          actions: [
            {
              label: "Decline",
              intent: "decline_open_ended_request",
              variant: "outline",
            },
            {
              label: "Check with One",
              intent: "check_fulfillment_with_one",
              variant: "primary",
            },
          ],
        },
      ],
      dataModel: { requestId: REQ_ID },
    },
  };
}

describe("Wave 111 Request scope modal, direct reply memory, and Coming soon gating", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    routerPush.mockReset();
    showMemorySavedMock.mockReset();
    appendMarkdownMemoryFactsMock.mockReset();
    loadMarkdownMemoryMock.mockReset();
    authState.userId = "owner_uid_wave111";
    vaultState.isVaultUnlocked = true;
    vi.spyOn(AuthService, "getIdToken").mockResolvedValue("mock-token");
    vi.spyOn(PersonalKnowledgeModelService, "loadDomainData").mockResolvedValue(
      {} as never,
    );
    loadMarkdownMemoryMock.mockResolvedValue({
      markdown:
        "<!-- PAGE: memory | updated: 2026-12-20 -->\n# Memory\n\n## Facts\n- Lives in San Francisco\n",
      persisted: true,
    });
    appendMarkdownMemoryFactsMock.mockImplementation(async (params) => {
      const text = params.facts?.[0]?.text ?? "";
      return {
        success: true,
        saved: 1,
        markdown: `<!-- PAGE: memory | updated: 2026-12-20 -->\n# Memory\n\n## Facts\n- Lives in San Francisco\n- ${text}\n`,
      };
    });
  });

  it("renders nested modal card full-width without duplicate sender header or Counter offer / No fee noise when payments are off", async () => {
    const recipientKey = await ensureMarketplaceRecipientKey("manish_requester_uid");
    const question = "What is your preferred airline for Tokyo trips?";

    vi.spyOn(AnswerRequestService, "gates").mockResolvedValue({
      requests: true,
      payments: false,
      payouts: false,
    });
    vi.spyOn(AnswerRequestService, "state").mockResolvedValue({
      role: "owner",
      requestStatus: "awaiting_owner_engagement",
      question,
      requesterDisplayName: "Manish Kumar",
      createdAt: "2026-12-20T12:00:00Z",
      expiresAt: "2026-12-24T12:00:00Z",
      formatPreference: "either",
    });
    vi.spyOn(AnswerRequestService, "inbox").mockResolvedValue([
      {
        requestId: REQ_ID,
        requesterUserId: "manish_requester_uid",
        requesterDisplayName: "Manish Kumar",
        question,
        status: "awaiting_owner_engagement",
        engagementMode: "owner_deferred",
        formatPreference: "either",
        offeredAmountCents: 0,
        remindMonthly: false,
        recipientKey,
        arrivalSurface: buildArrivalSurface("Manish Kumar", question),
        periodStart: null,
        periodEnd: null,
        resolutionMode: null,
        resolutionSkippedReason: null,
        proposedScopes: [],
      },
    ]);

    render(<AnswerRequestCard requestId={REQ_ID} />);

    const card = await screen.findByTestId(`open-ended-owner-card-${REQ_ID}`);
    // 1. Full width inside modal (no clipped max-w-[32rem] chat bubble width).
    expect(card.getAttribute("data-presentation")).toBe("dialog");
    expect(card.className).toContain("w-full");
    expect(card.className).toContain("max-w-none");
    expect(card.className).not.toContain("max-w-[32rem]");

    // 2. Single sender header from outer RequestStatusHeader; zero duplicate inside card.
    expect(screen.getByText(/From Manish Kumar/)).toBeInTheDocument();
    expect(screen.queryByText("Request from Manish Kumar")).toBeNull();
    expect(screen.queryByText("Active connection")).toBeNull();

    // 3. Production payments-off gating: no Counter offer, no No fee, no Price input; calm Coming soon state.
    expect(screen.queryByTestId("owner-toggle-counter-btn")).toBeNull();
    expect(screen.queryByText("Counter offer")).toBeNull();
    expect(screen.queryByText("No fee")).toBeNull();
    expect(screen.queryByText(/0 Hussh coins/i)).toBeNull();
    expect(screen.queryByLabelText(/Price \(USD\)/i)).toBeNull();
    expect(screen.getByTestId("owner-paid-coming-soon")).toHaveTextContent(
      /Paid answers.*Coming soon/i,
    );

    // 4. Calm inline direct reply composer open by default with Also remember this ON.
    expect(screen.getByTestId("owner-unified-reply-composer")).toBeVisible();
    const rememberSwitch = screen.getByTestId("owner-remember-reply-switch");
    expect(rememberSwitch).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "Send reply" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Check with One" })).toBeVisible();
  });

  it("persists manual reply into encrypted Personal Wiki with quiet Undo receipt when Also remember this is ON, pinned strictly to that requester", async () => {
    const recipientKey = await ensureMarketplaceRecipientKey("manish_pin_uid");
    const question = "What is your preferred airline for Tokyo trips?";
    let capturedEnvelope: MarketplaceEncryptedEnvelope | null = null;
    const releaseSpy = vi
      .spyOn(AnswerRequestService, "releaseVaultBlob")
      .mockImplementation(async (_token, _id, body) => {
        capturedEnvelope = body.envelope as unknown as MarketplaceEncryptedEnvelope;
        return {
          requestId: REQ_ID,
          status: "answered",
          amountCents: body.releasePriceCents,
          termsDigest: "e".repeat(64),
          vaultBlobRef: body.vaultBlobRef,
          remindMonthly: false,
          monthlyReminderPrompt: null,
        };
      });

    render(
      <OpenEndedOwnerFulfillmentCard
        presentation="dialog"
        paymentsEnabled={false}
        request={{
          requestId: REQ_ID,
          requesterUserId: "manish_pin_uid",
          requesterDisplayName: "Manish Kumar",
          question,
          status: "awaiting_owner_engagement",
          engagementMode: "owner_deferred",
          formatPreference: "either",
          offeredAmountCents: 0,
          remindMonthly: false,
          recipientKey,
          arrivalSurface: buildArrivalSurface("Manish Kumar", question),
          periodStart: null,
          periodEnd: null,
          resolutionMode: null,
          resolutionSkippedReason: null,
          proposedScopes: [],
        }}
      />,
    );

    const rememberSwitch = screen.getByTestId("owner-remember-reply-switch");
    expect(rememberSwitch).toHaveAttribute("aria-checked", "true");

    fireEvent.change(screen.getByPlaceholderText("Write a reply"), {
      target: { value: "ANA nonstop from SFO to Haneda." },
    });
    fireEvent.click(screen.getByTestId("owner-send-unified-reply-btn"));

    await waitFor(() => expect(releaseSpy).toHaveBeenCalledTimes(1));
    expect(releaseSpy).toHaveBeenCalledWith(
      "mock-token",
      REQ_ID,
      expect.objectContaining({
        releasePriceCents: 0,
        sourceKind: "unified_reply",
      }),
    );

    // Encrypted reply decrypts strictly for that single requester's key.
    expect(capturedEnvelope?.recipientKeyId).toBe(recipientKey.keyId);
    const decrypted = await decryptMarketplaceEnvelope({
      userId: "manish_pin_uid",
      envelope: capturedEnvelope!,
    });
    const verified = await verifyDecryptedUnifiedReplyPayload(decrypted);
    expect(verified.note).toBe("ANA nonstop from SFO to Haneda.");

    // Structured Q&A saved strictly to owner's encrypted Personal Wiki (one_memory) with Undo receipt.
    await waitFor(() => expect(appendMarkdownMemoryFactsMock).toHaveBeenCalledTimes(1));
    expect(appendMarkdownMemoryFactsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "owner_uid_wave111",
        vaultKey: "test-vault-key-wave111",
        vaultOwnerToken: "test-vault-owner-token-wave111",
        facts: [
          {
            section: "Facts",
            text: formatManualAnswerMemoryFact(
              question,
              "ANA nonstop from SFO to Haneda.",
            ),
          },
        ],
        confirmation: {
          confirmedByUser: true,
          surface: "web",
          source: "pkm_memory_edited_button",
        },
      }),
    );
    expect(showMemorySavedMock).toHaveBeenCalledTimes(1);
    expect(showMemorySavedMock).toHaveBeenCalledWith(
      expect.objectContaining({
        previousMarkdown: expect.stringContaining("Lives in San Francisco"),
        markdown: expect.stringContaining("ANA nonstop from SFO to Haneda."),
      }),
    );
    expect(
      screen.getByText(/Delivered privately · Saved to your memory\./),
    ).toBeInTheDocument();
  });

  it("skips Personal Wiki save when Also remember this is toggled OFF", async () => {
    const recipientKey = await ensureMarketplaceRecipientKey("manish_notsaved_uid");
    const releaseSpy = vi
      .spyOn(AnswerRequestService, "releaseVaultBlob")
      .mockResolvedValue({
        requestId: REQ_ID,
        status: "answered",
        amountCents: 0,
        termsDigest: "f".repeat(64),
        vaultBlobRef: {
          fileId: "reply_1",
          fileName: "reply.txt",
          sha256: "a".repeat(64),
          bytes: 20,
        },
        remindMonthly: false,
        monthlyReminderPrompt: null,
      });

    render(
      <OpenEndedOwnerFulfillmentCard
        presentation="dialog"
        paymentsEnabled={false}
        request={{
          requestId: REQ_ID,
          requesterUserId: "manish_notsaved_uid",
          requesterDisplayName: "Manish Kumar",
          question: "Gate code for today?",
          status: "awaiting_owner_engagement",
          engagementMode: "owner_deferred",
          formatPreference: "either",
          offeredAmountCents: 0,
          remindMonthly: false,
          recipientKey,
          periodStart: null,
          periodEnd: null,
          resolutionMode: null,
          resolutionSkippedReason: null,
          proposedScopes: [],
        }}
      />,
    );

    const rememberSwitch = screen.getByTestId("owner-remember-reply-switch");
    expect(rememberSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(rememberSwitch);
    expect(rememberSwitch).toHaveAttribute("aria-checked", "false");

    fireEvent.change(screen.getByPlaceholderText("Write a reply"), {
      target: { value: "Lobby desk will let you up." },
    });
    fireEvent.click(screen.getByTestId("owner-send-unified-reply-btn"));

    await waitFor(() => expect(releaseSpy).toHaveBeenCalledTimes(1));
    expect(appendMarkdownMemoryFactsMock).not.toHaveBeenCalled();
    expect(showMemorySavedMock).not.toHaveBeenCalled();
  });

  it("replaces requester-side Counter price controls with Coming soon when payments are off", async () => {
    authState.userId = "requester_uid_wave111";
    vi.spyOn(AnswerRequestService, "gates").mockResolvedValue({
      requests: true,
      payments: false,
      payouts: false,
    });
    vi.spyOn(AnswerRequestService, "state").mockResolvedValue({
      role: "requester",
      requestStatus: "awaiting_owner",
      question: "Can you share your Q4 letter?",
      negotiationState: "countered_by_owner",
      negotiationRound: 2,
      offeredAmountCents: 1000,
    });
    vi.spyOn(AnswerRequestService, "payment").mockResolvedValue({
      requestStatus: "awaiting_owner",
      orderStatus: null,
      amountCents: 1000,
      currency: "usd",
      checkoutUrl: null,
      paidAt: null,
      refundedAt: null,
      refundReason: null,
      preparationStatus: "preparing",
      reconciliationRequired: false,
      fulfilment: "owner_device",
      answerDeadlineAt: null,
      answerDeadlineHours: 72,
    });

    render(<AnswerRequestCard requestId={REQ_ID} />);

    expect(await screen.findByTestId("requester-paid-coming-soon")).toHaveTextContent(
      /Paid answers.*Coming soon/i,
    );
    expect(screen.queryByRole("button", { name: "Counter price" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept offer" })).toBeNull();
  });
});
