// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import {
  DirectMessageAnswerRequestDialog,
  DirectMessageInfoRequestLauncher,
  DirectMessageLocationShareDialog,
  DirectMessageWalletShareDialog,
} from "@/components/direct-messages/direct-message-share-request-dialogs";
import { DirectMessageCardRequestDialog } from "@/components/direct-messages/direct-message-card-request-dialog";
import { bootstrapCurrentUserLocationRecipientKey } from "@/lib/one-location/key-bootstrap";
import { bootstrapCurrentUserMarketplaceRecipientKey } from "@/lib/one-marketplace/key-bootstrap";
import {
  formatAnswerRequestReference,
  formatInfoRequestReference,
  formatLocationShareReference,
} from "@/lib/direct-messages/shared-content-contract";
import { PersonProfileService } from "@/lib/services/person-profile-service";
import { AnswerRequestService, AnswerRequestAlreadyPendingError } from "@/lib/services/answer-request-service";
import { OneLocationService } from "@/lib/one-location/service";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { encryptLocationForRecipient } from "@/lib/one-location/encryption";
import { WalletService, type WalletCardSummary } from "@/lib/services/wallet-service";
import { WalletCardAccessService } from "@/lib/services/wallet-card-access-service";
import { prepareTemporaryCardShares } from "@/lib/services/wallet-card-share-service";

const mockAuthState = vi.hoisted(() => ({
  user: { getIdToken: vi.fn(async () => "firebase-id-token") },
  userId: "user-owner",
}));

const mockVaultState = vi.hoisted(() => ({
  isVaultUnlocked: true,
  vaultKey: "test-vault-key",
  vaultOwnerToken: "test-vault-token",
}));

const mockInfoRequestHook = vi.hoisted(() => ({
  available: true,
  pending: false,
  error: null as string | null,
  submitWithReceipt: vi.fn(),
}));

const mockLocationSettings = vi.hoisted(() => ({
  settings: {
    precision: "approximate" as "precise" | "approximate",
    sharing_state: "on" as "on" | "off" | "paused",
  },
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => mockAuthState,
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => mockVaultState,
}));

vi.mock("@/lib/consent/use-person-information-request", () => ({
  usePersonInformationRequest: () => mockInfoRequestHook,
}));

vi.mock("@/components/consent/information-request-price", () => ({
  InformationRequestPriceReview: () => null,
}));

vi.mock("@/lib/location/account-settings", () => ({
  useLocationAccountSettings: () => mockLocationSettings,
}));

vi.mock("@/lib/one-location/encryption", () => ({
  encryptLocationForRecipient: vi.fn(async () => ({
    ciphertext: "enc-loc-ciphertext",
    iv: "enc-iv",
    tag: "enc-tag",
    ephemeralPublicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
    recipientKeyId: "peer-key-1",
    algorithm: "ECDH-ES+A256GCM",
    version: 1,
    capturedAt: "2026-12-10T08:00:00Z",
    metadata: {},
  })),
}));
vi.mock("@/lib/one-location/key-bootstrap", () => ({
  bootstrapCurrentUserLocationRecipientKey: vi.fn(),
}));
vi.mock("@/lib/one-marketplace/key-bootstrap", () => ({
  bootstrapCurrentUserMarketplaceRecipientKey: vi.fn(),
}));

vi.mock("@/lib/services/wallet-card-share-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/wallet-card-share-service")>();
  return {
    ...actual,
    prepareTemporaryCardShares: vi.fn(),
  };
});

const UUID_V7_BUNDLE = "0194f1a2-7b3c-7def-8123-456789abcdef";
const UUID_V7_GRANT = "0194f1a2-7b3c-7def-9456-456789abcdef";

function buildCardSummary(overrides: Partial<WalletCardSummary> & { cardId: string }): WalletCardSummary {
  return {
    nickname: "Test Card",
    brand: "visa",
    last4: "4242",
    expiryMonth: 12,
    expiryYear: 2028,
    issuingRegion: "US",
    createdAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

describe("People Messaging in-thread share & request dialogs (#10600 Phase 1a)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthState.userId = "user-owner";
    publishValidatedAuthSessionOwner("user-owner");
    vi.mocked(bootstrapCurrentUserLocationRecipientKey).mockResolvedValue({ userId: "user-owner", publicKeyJwk: { kty: "EC" } } as Awaited<ReturnType<typeof bootstrapCurrentUserLocationRecipientKey>>);
    vi.mocked(bootstrapCurrentUserMarketplaceRecipientKey).mockResolvedValue({} as Awaited<ReturnType<typeof bootstrapCurrentUserMarketplaceRecipientKey>>);
    OneLocationStateResource.discardAll();
    mockVaultState.isVaultUnlocked = true;
    mockVaultState.vaultKey = "test-vault-key";
    mockVaultState.vaultOwnerToken = "test-vault-token";
    mockInfoRequestHook.available = true;
    mockInfoRequestHook.pending = false;
    mockInfoRequestHook.error = null;
    mockLocationSettings.settings = {
      precision: "approximate",
      sharing_state: "on",
    };
  });

  afterEach(() => {
    cleanup();
    publishValidatedAuthSessionOwner(null);
    OneLocationStateResource.discardAll();
  });

  it.each(["vault", "account", "reopen"])("retires sharing without a stuck dialog or late card after %s changes", async boundary => {
    vi.spyOn(OneLocationService, "listRecipientsPage").mockResolvedValue({
      items: [{ userId: "user-peer", publicPersonRef: "peer-ref-1", displayName: "Bob",
        canReceiveLocation: true, keyId: "peer-key-1", publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" } }],
      page: 1, limit: 50, hasMore: false, total: 1,
    } as Awaited<ReturnType<typeof OneLocationService.listRecipientsPage>>);
    const point = { latitude: 37, longitude: -122, accuracyMeters: 12, capturedAt: "2026-12-14T12:00:00Z" };
    let finishOldCapture!: (value: typeof point) => void;
    vi.spyOn(OneLocationService, "captureCurrentPosition")
      .mockImplementationOnce(() => new Promise(resolve => { finishOldCapture = resolve; }))
      .mockResolvedValue(point);
    const create = vi.spyOn(OneLocationService, "createGrantWithEnvelope").mockResolvedValue({
      grant: { id: UUID_V7_GRANT, ownerUserId: "user-owner", recipientUserId: "user-peer", recipientKeyId: "peer-key-1",
        status: "active", consentScope: "location.live", capabilityScopes: [], durationHours: 1 },
    } as Awaited<ReturnType<typeof OneLocationService.createGrantWithEnvelope>>);
    const props = { open: true, onOpenChange: vi.fn(), peerPersonRef: "peer-ref-1", peerDisplayName: "Bob", onSendOpaqueMessage: vi.fn().mockResolvedValue(undefined) };
    const view = render(<DirectMessageLocationShareDialog {...props} />);
    let submit = await screen.findByTestId("dm-location-share-submit");
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(submit);
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    if (boundary === "reopen") {
      view.rerender(<DirectMessageLocationShareDialog {...props} open={false} />);
      view.rerender(<DirectMessageLocationShareDialog {...props} />);
      submit = await screen.findByTestId("dm-location-share-submit");
    } else act(() => {
      if (boundary === "vault") advanceVaultSessionEpoch();
      else { publishValidatedAuthSessionOwner("different-owner"); publishValidatedAuthSessionOwner("user-owner"); }
    });
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(props.onSendOpaqueMessage).toHaveBeenCalledTimes(1));
    await act(async () => { finishOldCapture(point); });
    expect(create).toHaveBeenCalledTimes(1);
    expect(props.onSendOpaqueMessage).toHaveBeenCalledTimes(1);
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("uses clear field labels without changing the requested scope", async () => {
    const items = Array.from({ length: 12 }, (_, index) => ({
      scopeRef: `scope-${index}`, label: index === 0 ? "Source statement period start" : `Field ${index}`, domain: "financial",
      sensitivity: "Standard", wildcard: false,
    }));
    items.push({
      scopeRef: "scope-postal", label: "Saved Places Locations Items Address Details Postal Code",
      domain: "location", sensitivity: "Standard", wildcard: false,
    });
    vi.spyOn(PersonProfileService, "getViewer").mockResolvedValue({
      personRef: "peer-ref-1", displayName: "Bob", requestableScopes: items,
    } as Awaited<ReturnType<typeof PersonProfileService.getViewer>>);
    mockInfoRequestHook.submitWithReceipt.mockResolvedValue({ bundle: { bundleId: UUID_V7_BUNDLE } });
    render(<DirectMessageInfoRequestLauncher open onOpenChange={vi.fn()} peerPersonRef="peer-ref-1"
      peerDisplayName="Bob" onSendOpaqueMessage={vi.fn().mockResolvedValue(undefined)} />);

    fireEvent.click(await screen.findByRole("button", { name: "Show more fields" }));
    const postal = await screen.findByRole("button", { name: "Saved place: postal code" });
    expect(screen.getByRole("region", { name: "Places and location" })).toBeTruthy();
    expect(screen.getByTestId("dm-info-request-scope-row-scope-0").textContent).toContain("Statement start date");
    fireEvent.click(postal);
    fireEvent.change(screen.getByTestId("dm-info-request-purpose"), { target: { value: "Send a letter" } });
    fireEvent.click(screen.getByRole("button", { name: /Send request/i }));
    await waitFor(() => expect(mockInfoRequestHook.submitWithReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ scopeRefs: ["scope-0", "scope-postal"] }),
    ));
  });

  it.each([false, true])("reuses an info-request retry only for the same owner (owner changed=%s)", async (ownerChanged) => {
    vi.spyOn(PersonProfileService, "getViewer").mockResolvedValue({
      personRef: "peer-ref-1",
      displayName: "Bob",
      requestableScopes: [
        {
          scopeRef: "profile.email",
          label: "Work email",
          sensitivity: "Standard",
          wildcard: false,
        },
      ],
    } as Awaited<ReturnType<typeof PersonProfileService.getViewer>>);

    mockInfoRequestHook.submitWithReceipt.mockResolvedValue({
      bundle: { bundleId: UUID_V7_BUNDLE },
    });

    const onSendOpaqueMessage = vi
      .fn<(content: string, clientMessageId: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Temporary thread delivery failure"))
      .mockResolvedValueOnce(undefined);
    const onOpenChange = vi.fn();

    const view = render(
      <DirectMessageInfoRequestLauncher
        open={true}
        onOpenChange={onOpenChange}
        peerPersonRef="peer-ref-1"
        peerDisplayName="Bob"
        onSendOpaqueMessage={onSendOpaqueMessage}
      />,
    );

    const purposeInput = await screen.findByTestId("dm-info-request-purpose");
    await screen.findByTestId("dm-info-request-scope-row-profile.email");

    fireEvent.change(purposeInput, {
      target: { value: "Need your work email to send the signed agreement." },
    });

    const submitButton = screen.getByRole("button", { name: /Send request/i });
    await waitFor(() => {
      expect((submitButton as HTMLButtonElement).disabled).toBe(false);
    });

    // Attempt 1: bundle creation succeeds, opaque DM post fails -> visible error shown, dialog stays open.
    fireEvent.click(submitButton);
    await waitFor(() => {
      expect(screen.getByTestId("dm-info-request-send-error").textContent).toContain(
        "Temporary thread delivery failure",
      );
    });
    expect(mockInfoRequestHook.submitWithReceipt).toHaveBeenCalledTimes(1);
    expect(onSendOpaqueMessage).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    const [firstToken, firstClientMsgId] = onSendOpaqueMessage.mock.calls[0]!;
    expect(firstToken).toBe(formatInfoRequestReference(UUID_V7_BUNDLE));

    if (ownerChanged) {
      mockAuthState.userId = "second-owner";
      mockInfoRequestHook.submitWithReceipt.mockResolvedValue({ bundle: { bundleId: UUID_V7_GRANT } });
      view.rerender(<DirectMessageInfoRequestLauncher open onOpenChange={onOpenChange}
        peerPersonRef="peer-ref-1" peerDisplayName="Bob" onSendOpaqueMessage={onSendOpaqueMessage} />);
    }
    // Attempt 2 (retry with unchanged draft): MUST NOT create a duplicate bundle; reuses bundleId + clientMessageId.
    fireEvent.click(submitButton);
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(mockInfoRequestHook.submitWithReceipt).toHaveBeenCalledTimes(ownerChanged ? 2 : 1);
    expect(onSendOpaqueMessage).toHaveBeenCalledTimes(2);
    if (ownerChanged) {
      expect(onSendOpaqueMessage.mock.calls[1]![0]).toBe(formatInfoRequestReference(UUID_V7_GRANT));
      expect(onSendOpaqueMessage.mock.calls[1]![1]).not.toBe(firstClientMsgId);
    } else expect(onSendOpaqueMessage.mock.calls[1]).toEqual([firstToken, firstClientMsgId]);
  });

  it.each(["timed", "until_stopped"] as const)("shares encrypted live location (%s) in-thread with persisted precision and idempotent retry without redirecting", async (durationMode) => {
    vi.spyOn(OneLocationService, "listRecipientsPage").mockResolvedValue({
      items: [
        {
          userId: "user-peer",
          publicPersonRef: "peer-ref-1",
          displayName: "Bob",
          canReceiveLocation: true,
          keyId: "peer-key-1",
          publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
        },
      ],
      page: 1,
      limit: 50,
      hasMore: false,
      total: 1,
    } as Awaited<ReturnType<typeof OneLocationService.listRecipientsPage>>);

    vi.spyOn(OneLocationService, "captureCurrentPosition").mockResolvedValue({
      latitude: 37.7749,
      longitude: -122.4194,
      accuracyMeters: 12,
      capturedAt: "2026-12-10T08:00:00Z",
    });

    const createGrantSpy = vi
      .spyOn(OneLocationService, "createGrantWithEnvelope")
      .mockResolvedValue({
        grant: {
          id: UUID_V7_GRANT,
          ownerUserId: "user-owner",
          recipientUserId: "user-peer",
          recipientKeyId: "peer-key-1",
          status: "active",
          consentScope: "location.live",
          capabilityScopes: [],
          durationMode,
          durationHours: durationMode === "timed" ? 1 : null,
          expiresAt: durationMode === "timed" ? new Date(Date.now() + 3_600_000).toISOString() : null,
        },
      } as Awaited<ReturnType<typeof OneLocationService.createGrantWithEnvelope>>);

    const onSendOpaqueMessage = vi
      .fn<(content: string, clientMessageId: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Message post dropped"))
      .mockResolvedValueOnce(undefined);
    const onOpenChange = vi.fn();

    render(
      <DirectMessageLocationShareDialog
        open={true}
        onOpenChange={onOpenChange}
        peerPersonRef="peer-ref-1"
        peerDisplayName="Bob"
        onSendOpaqueMessage={onSendOpaqueMessage}
      />,
    );

    const submitButton = await screen.findByTestId("dm-location-share-submit");
    await waitFor(() => {
      expect((submitButton as HTMLButtonElement).disabled).toBe(false);
    });

    if (durationMode === "until_stopped") {
      fireEvent.click(screen.getByRole("radio", { name: "Until stopped" }));
      expect(screen.getByRole("radio", { name: "Until stopped" })).toHaveAttribute("aria-checked", "true");
    }

    fireEvent.click(submitButton);
    await waitFor(() => {
      expect(screen.getByTestId("dm-location-share-error").textContent).toContain(
        "Message post dropped",
      );
    });
    expect(encryptLocationForRecipient).toHaveBeenCalledTimes(1);
    expect(createGrantSpy).toHaveBeenCalledTimes(1);
    expect(createGrantSpy.mock.calls[0]![0]).toMatchObject({
      recipientUserId: "user-peer",
      recipientKeyId: "peer-key-1",
      shareKind: "share",
      durationMode,
      ...(durationMode === "timed" ? { durationHours: 1 } : {}),
      envelope: expect.objectContaining({
        publicationContext: "private_foreground",
        metadata: expect.objectContaining({ precision: "approximate" }),
      }),
    });
    if (durationMode === "until_stopped") {
      expect(createGrantSpy.mock.calls[0]![0]).not.toHaveProperty("durationHours");
    }

    const [firstToken, firstClientMsgId] = onSendOpaqueMessage.mock.calls[0]!;
    expect(firstToken).toBe(formatLocationShareReference(UUID_V7_GRANT));

    // Retry reuses grantId and clientMessageId without calling createGrantWithEnvelope again.
    fireEvent.click(submitButton);
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(createGrantSpy).toHaveBeenCalledTimes(1);
    expect(onSendOpaqueMessage).toHaveBeenCalledTimes(2);
    expect(onSendOpaqueMessage.mock.calls[1]).toEqual([firstToken, firstClientMsgId]);
  });

  it("enforces Plane C VaultItemGovernance.shareable === true in Wallet share dialog and never offers private cards", async () => {
    vi.spyOn(WalletService, "listCardSummaries").mockResolvedValue([
      buildCardSummary({
        cardId: "card-default-private",
        nickname: "Private Corporate Amex",
        brand: "amex",
        last4: "1001",
        governance: undefined,
      }),
      buildCardSummary({
        cardId: "card-explicit-private",
        nickname: "Secret Debit Card",
        brand: "mastercard",
        last4: "2002",
        governance: {
          shareable: false,
          retention: "forever",
          updatedAt: "2026-12-01T00:00:00Z",
        },
      }),
      buildCardSummary({
        cardId: "card-shareable-1",
        nickname: "Shared Travel Visa",
        brand: "visa",
        last4: "4242",
        governance: {
          shareable: true,
          retention: "forever",
          updatedAt: "2026-12-01T00:00:00Z",
        },
      }),
    ]);

    vi.spyOn(WalletCardAccessService, "state").mockResolvedValue({
      eligible: true,
      grants: [],
    } as unknown as Awaited<ReturnType<typeof WalletCardAccessService.state>>);

    const encryptedPayload = {
      "peer-ref-1": {
        recipientKeyId: "k1",
        ciphertext: "enc-card",
        iv: "iv",
        tag: "tag",
        wrappedKey: "wk",
        algorithm: "AES-256-GCM",
        version: 1,
      },
    };
    vi.mocked(prepareTemporaryCardShares).mockResolvedValue(
      encryptedPayload as unknown as Awaited<ReturnType<typeof prepareTemporaryCardShares>>,
    );

    const shareSpy = vi.spyOn(WalletCardAccessService, "share").mockResolvedValue({
      grants: [{ id: UUID_V7_GRANT }],
    } as unknown as Awaited<ReturnType<typeof WalletCardAccessService.share>>);

    const onShared = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <DirectMessageWalletShareDialog
        open={true}
        onOpenChange={onOpenChange}
        peerPersonRef="peer-ref-1"
        peerDisplayName="Bob"
        onShared={onShared}
      />,
    );

    await screen.findByTestId("dm-wallet-share-card-card-shareable-1");

    // Non-shareable cards MUST never be rendered or offered.
    expect(screen.queryByTestId("dm-wallet-share-card-card-default-private")).toBeNull();
    expect(screen.queryByTestId("dm-wallet-share-card-card-explicit-private")).toBeNull();
    expect(screen.queryByText("Private Corporate Amex")).toBeNull();
    expect(screen.queryByText("Secret Debit Card")).toBeNull();

    const submitButton = screen.getByTestId("dm-wallet-share-submit");
    expect((submitButton as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(submitButton);
    await waitFor(() => {
      expect(onShared).toHaveBeenCalledWith(UUID_V7_GRANT);
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    expect(prepareTemporaryCardShares).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-owner" }),
      "card-shareable-1",
      ["peer-ref-1"],
    );
    expect(shareSpy).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-owner" }),
      "card-shareable-1",
      ["peer-ref-1"],
      15,
      expect.any(String),
      encryptedPayload,
    );
  });

  it.each([
    { option: "Either", wire: "either", title: "Ask a question", intent: "question" },
    { option: "Document", wire: "pdf", title: "Request a document", intent: "files" },
    { option: "Answer", wire: "structured", title: "Ask a question", intent: "question" },
  ] as const)("uses the shared request presentation while preserving the $wire request contract", async ({ option, wire, title, intent }) => {
    const create = vi.spyOn(AnswerRequestService, "create").mockResolvedValue({
      requestId: UUID_V7_BUNDLE,
    } as Awaited<ReturnType<typeof AnswerRequestService.create>>);
    const onSendOpaqueMessage = vi.fn(async () => undefined);
    const onOpenChange = vi.fn();
    render(<DirectMessageAnswerRequestDialog open onOpenChange={onOpenChange}
      peerPersonRef="peer-ref-1" peerDisplayName="Bob" onSendOpaqueMessage={onSendOpaqueMessage} />);
    const send = screen.getByRole("button", { name: "Send request" });
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: option, exact: true }));
    expect(screen.getByRole("dialog", { name: title })).toHaveAttribute("data-request-dialog", intent);
    expect(screen.getByText("To Bob", { exact: true })).toBeVisible();
    expect(screen.getByText("They choose what to share.")).toBeVisible();
    fireEvent.change(screen.getByTestId("dm-answer-request-input"), { target: { value: "Please share the latest statement." } });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(create).toHaveBeenCalledExactlyOnceWith("firebase-id-token", "peer-ref-1", {
      question: "Please share the latest statement.",
      periodStart: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      periodEnd: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      engagementMode: "owner_deferred",
      formatPreference: wire,
    }, { clientRequestId: expect.any(String), preventPendingDuplicate: true, isEffectCurrent: expect.any(Function) });
    expect(onSendOpaqueMessage).toHaveBeenCalledExactlyOnceWith(
      formatAnswerRequestReference(UUID_V7_BUNDLE),
      expect.any(String),
      expect.objectContaining({
        kind: "answer",
        requestId: UUID_V7_BUNDLE,
        role: "requester",
        requestStatus: "awaiting_owner_engagement",
        formatPreference: wire,
      }),
    );
  });

  it.each(["123456", "1234567", " 1234567 "])("blocks an undersized question (%s) before contacting the service", question => {
    const create = vi.spyOn(AnswerRequestService, "create");
    const onSend = vi.fn();
    render(<DirectMessageAnswerRequestDialog open onOpenChange={vi.fn()}
      peerPersonRef="peer-ref-1" peerDisplayName="Bob" onSendOpaqueMessage={onSend} />);
    const input = screen.getByRole("textbox", { name: "Your question" });
    fireEvent.change(input, { target: { value: question } });
    expect(input).toHaveAttribute("minlength", "8");
    expect(input).toHaveAccessibleDescription("Use at least 8 characters.");
    const send = screen.getByRole("button", { name: "Send request" });
    expect(send).toBeDisabled();
    fireEvent.click(send);
    expect(create).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("sends a question at the service's eight-character minimum", async () => {
    const create = vi.spyOn(AnswerRequestService, "create").mockResolvedValue({
      requestId: UUID_V7_BUNDLE,
    } as Awaited<ReturnType<typeof AnswerRequestService.create>>);
    const onSend = vi.fn(async () => undefined);
    render(<DirectMessageAnswerRequestDialog open onOpenChange={vi.fn()}
      peerPersonRef="peer-ref-1" peerDisplayName="Bob" onSendOpaqueMessage={onSend} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Your question" }), { target: { value: " 12345678 " } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(create).toHaveBeenCalledWith("firebase-id-token", "peer-ref-1",
      expect.objectContaining({ question: "12345678" }), expect.any(Object));
  });

  it("keeps the reviewed document period, request key and card identity stable across a midnight retry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-15T23:59:00Z"));
      const create = vi.spyOn(AnswerRequestService, "create").mockResolvedValue({ requestId: UUID_V7_BUNDLE });
      const send = vi.fn().mockRejectedValueOnce(new Error("Delivery unconfirmed")).mockResolvedValueOnce(undefined);
      const close = vi.fn();
      render(<DirectMessageAnswerRequestDialog open onOpenChange={close}
        peerPersonRef="peer-ref-1" peerDisplayName="Bob" onSendOpaqueMessage={send} />);
      fireEvent.change(screen.getByTestId("dm-answer-request-input"), { target: { value: "Please share the signed agreement." } });
      fireEvent.click(screen.getByRole("button", { name: "Send request" }));
      await screen.findByText("Delivery unconfirmed");
      vi.setSystemTime(new Date("2026-12-16T00:01:00Z"));
      fireEvent.click(screen.getByRole("button", { name: "Send request" }));
      await waitFor(() => expect(close).toHaveBeenCalledWith(false));
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1].slice(0, 3)).toEqual(create.mock.calls[0].slice(0, 3));
      expect(create.mock.calls[1][3]?.clientRequestId).toBe(create.mock.calls[0][3]?.clientRequestId);
      expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    } finally { vi.useRealTimers(); }
  });

  it("sends the single question card without hidden date constraints or response choices", async () => {
    const create = vi.spyOn(AnswerRequestService, "create").mockResolvedValue({ requestId: UUID_V7_BUNDLE });
    const send = vi.fn().mockResolvedValue(undefined);
    render(<DirectMessageAnswerRequestDialog open presentation="question" onOpenChange={vi.fn()}
      peerPersonRef="peer-ref-1" peerDisplayName="Bob" onSendOpaqueMessage={send} />);
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(screen.getByText(/Nothing is charged when you ask\./)).toBeVisible();
    expect(screen.queryByText(/agent stays asleep/)).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("What is the best way to contact you?"), { target: { value: "What is the best way to contact you?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(bootstrapCurrentUserMarketplaceRecipientKey).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledExactlyOnceWith("firebase-id-token", "peer-ref-1", {
      question: "What is the best way to contact you?", engagementMode: "owner_deferred", formatPreference: "either",
    }, { clientRequestId: expect.any(String), preventPendingDuplicate: true, isEffectCurrent: expect.any(Function) });
  });

  it.each(["question", "card"] as const)("rejects a fresh %s request after owner withdrawal despite retained props", async kind => {
    const createQuestion = vi.spyOn(AnswerRequestService, "create");
    const createCard = vi.spyOn(WalletCardAccessService, "createRequest");
    const callback = vi.fn();
    const props = { open: true, onOpenChange: vi.fn(), peerPersonRef: "peer-ref-1", peerDisplayName: "Bob" };
    if (kind === "question") {
      render(<DirectMessageAnswerRequestDialog {...props} presentation="question" onSendOpaqueMessage={callback} />);
      fireEvent.change(screen.getByTestId("dm-answer-request-input"), { target: { value: "What is the best way to contact you?" } });
    } else render(<DirectMessageCardRequestDialog {...props} onRequested={callback} />);
    act(() => publishValidatedAuthSessionOwner(null));
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await act(async () => {});
    expect(bootstrapCurrentUserMarketplaceRecipientKey).not.toHaveBeenCalled();
    expect(bootstrapCurrentUserLocationRecipientKey).not.toHaveBeenCalled();
    expect(createQuestion).not.toHaveBeenCalled();
    expect(createCard).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it.each(["vault", "account", "peer", "close"] as const)("does not send a question after its %s is retired", async boundary => {
    let finish!: () => void;
    vi.mocked(bootstrapCurrentUserMarketplaceRecipientKey).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({} as Awaited<ReturnType<typeof bootstrapCurrentUserMarketplaceRecipientKey>>); }));
    const create = vi.spyOn(AnswerRequestService, "create");
    const props = { open: true, presentation: "question" as const, onOpenChange: vi.fn(), peerPersonRef: "peer-ref-1", peerDisplayName: "Bob", onSendOpaqueMessage: vi.fn() };
    const view = render(<DirectMessageAnswerRequestDialog {...props} />);
    fireEvent.change(screen.getByTestId("dm-answer-request-input"), { target: { value: "What is the best way to contact you?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    if (boundary === "peer") view.rerender(<DirectMessageAnswerRequestDialog {...props} peerPersonRef="other-peer" />);
    else if (boundary === "close") view.rerender(<DirectMessageAnswerRequestDialog {...props} open={false} />);
    else act(() => { if (boundary === "vault") advanceVaultSessionEpoch(); else { publishValidatedAuthSessionOwner("different-owner"); publishValidatedAuthSessionOwner("user-owner"); } });
    await act(async () => finish());
    expect(create).not.toHaveBeenCalled();
    expect(props.onSendOpaqueMessage).not.toHaveBeenCalled();
  });

  it("requests a card without reading saved cards, retries the same request and refreshes only on acknowledgment", async () => {
    const create = vi.spyOn(WalletCardAccessService, "createRequest")
      .mockRejectedValueOnce(new Error("Response lost"))
      .mockResolvedValueOnce({} as Awaited<ReturnType<typeof WalletCardAccessService.createRequest>>);
    const readCards = vi.spyOn(WalletService, "listCardSummaries");
    const share = vi.spyOn(WalletCardAccessService, "share");
    const onRequested = vi.fn(), onOpenChange = vi.fn();
    render(<DirectMessageCardRequestDialog open onOpenChange={onOpenChange} peerPersonRef="peer-ref-1" peerDisplayName="Bob" onRequested={onRequested} />);
    expect(screen.getByRole("dialog", { name: "Request a card" })).toHaveAttribute("data-request-dialog", "card");
    expect(screen.getByText("Ask Bob to choose a card to share with you.")).toBeVisible();
    const submit = screen.getByRole("button", { name: "Send request" });
    fireEvent.click(submit);
    await screen.findByRole("alert");
    expect(onRequested).not.toHaveBeenCalled();
    fireEvent.click(submit);
    await waitFor(() => expect(onRequested).toHaveBeenCalledOnce());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1].slice(1)).toEqual(create.mock.calls[0].slice(1));
    expect(readCards).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
  });

  it.each(["vault", "account", "peer", "close"] as const)("does not create or publish a card request after its %s is retired", async boundary => {
    let finish!: () => void;
    vi.mocked(bootstrapCurrentUserLocationRecipientKey).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ userId: "user-owner", publicKeyJwk: { kty: "EC" } } as Awaited<ReturnType<typeof bootstrapCurrentUserLocationRecipientKey>>); }));
    const create = vi.spyOn(WalletCardAccessService, "createRequest");
    const props = { open: true, onOpenChange: vi.fn(), peerPersonRef: "peer-ref-1", peerDisplayName: "Bob", onRequested: vi.fn() };
    const view = render(<DirectMessageCardRequestDialog {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    if (boundary === "peer") view.rerender(<DirectMessageCardRequestDialog {...props} peerPersonRef="other-peer" />);
    else if (boundary === "close") view.rerender(<DirectMessageCardRequestDialog {...props} open={false} />);
    else act(() => { if (boundary === "vault") advanceVaultSessionEpoch(); else { publishValidatedAuthSessionOwner("different-owner"); publishValidatedAuthSessionOwner("user-owner"); } });
    await act(async () => finish());
    expect(create).not.toHaveBeenCalled();
    expect(props.onRequested).not.toHaveBeenCalled();
  });

  it("does not refresh or dismiss a different chat after a card creation finishes late", async () => {
    let finish!: () => void;
    const create = vi.spyOn(WalletCardAccessService, "createRequest").mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({} as Awaited<ReturnType<typeof WalletCardAccessService.createRequest>>); }));
    const props = { open: true, onOpenChange: vi.fn(), peerPersonRef: "peer-ref-1", peerDisplayName: "Bob", onRequested: vi.fn() };
    const view = render(<DirectMessageCardRequestDialog {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    view.rerender(<DirectMessageCardRequestDialog {...props} peerPersonRef="other-peer" />);
    await act(async () => finish());
    expect(props.onRequested).not.toHaveBeenCalled();
    expect(props.onOpenChange).not.toHaveBeenCalled();
  });

  it("does not publish another card for an equivalent pending document request", async () => {
    const create = vi.spyOn(AnswerRequestService, "create").mockRejectedValueOnce(new AnswerRequestAlreadyPendingError());
    const onSendOpaqueMessage = vi.fn();
    render(<DirectMessageAnswerRequestDialog open onOpenChange={() => {}}
      peerPersonRef="peer-ref-1" peerDisplayName="Bob" onSendOpaqueMessage={onSendOpaqueMessage} />);
    const input = screen.getByTestId("dm-answer-request-input");
    fireEvent.change(input, { target: { value: "Please share the signed agreement." } });
    const send = screen.getByRole("button", { name: "Send request" });
    fireEvent.click(send);
    expect(await screen.findByText("This request is already waiting for a response.")).toBeVisible();
    expect(send).toBeDisabled();
    expect(input).toHaveValue("Please share the signed agreement.");
    expect(onSendOpaqueMessage).not.toHaveBeenCalled();
    fireEvent.click(send);
    expect(create).toHaveBeenCalledOnce();
    fireEvent.change(input, { target: { value: "Please share a different agreement." } });
    expect(send).toBeEnabled();
  });

  it("explains a short request without sending it and keeps Cancel available", () => {
    const create = vi.spyOn(AnswerRequestService, "create");
    const onOpenChange = vi.fn();
    render(<DirectMessageAnswerRequestDialog open onOpenChange={onOpenChange}
      peerPersonRef="peer-ref-1" peerDisplayName="Bob" onSendOpaqueMessage={vi.fn()} />);
    const input = screen.getByRole("textbox", { name: "Your question" });
    fireEvent.change(input, { target: { value: "Hi" } });
    expect(input).toHaveAccessibleDescription("Use at least 8 characters.");
    expect(screen.getByRole("button", { name: "Send request" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(create).not.toHaveBeenCalled();
  });

  it("blocks Wallet sharing fail-closed when all saved cards are private (shareable: false)", async () => {
    vi.spyOn(WalletService, "listCardSummaries").mockResolvedValue([
      buildCardSummary({
        cardId: "card-only-private",
        nickname: "Personal Visa",
        last4: "9999",
        governance: {
          shareable: false,
          retention: "forever",
          updatedAt: "2026-12-01T00:00:00Z",
        },
      }),
    ]);

    const shareSpy = vi.spyOn(WalletCardAccessService, "share");

    render(
      <DirectMessageWalletShareDialog
        open={true}
        onOpenChange={vi.fn()}
        peerPersonRef="peer-ref-1"
        peerDisplayName="Bob"
        onShared={vi.fn()}
      />,
    );

    const emptyNotice = await screen.findByTestId("dm-wallet-share-empty");
    expect(emptyNotice.textContent).toContain("private by default");
    expect(screen.queryByText("Personal Visa")).toBeNull();

    const submitButton = screen.getByTestId("dm-wallet-share-submit") as HTMLButtonElement;
    expect(submitButton.disabled).toBe(true);
    expect(shareSpy).not.toHaveBeenCalled();
  });
});
