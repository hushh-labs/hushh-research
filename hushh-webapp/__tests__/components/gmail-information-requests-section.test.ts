import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CacheService } from "@/lib/services/cache-service";
import { selectKycRequestFromFeed, takeFeedKycSelection } from "@/lib/feed/kyc-selection";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import GmailInformationRequestsSection, {
  isExactDraftCandidate,
} from "@/components/gmail/gmail-information-requests-section";
import { projectDomainDataForScope } from "@/lib/personal-knowledge-model/manifest";
import type { GmailInformationRequestWorkflow } from "@/lib/services/gmail-information-requests-service";

const gmailServiceMocks = vi.hoisted(() => ({
  getPreference: vi.fn(),
  setPreference: vi.fn(),
  list: vi.fn(),
  scanStream: vi.fn(),
}));
const handoffMocks = vi.hoisted(() => ({
  createHandoff: vi.fn(),
  navigateToAgentChat: vi.fn(),
  push: vi.fn(),
}));

vi.mock("@/lib/services/gmail-information-requests-service", () => ({
  GmailInformationRequestsService: gmailServiceMocks,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: handoffMocks.push }),
}));
vi.mock("@/lib/navigation/agent-navigation", () => ({
  navigateToAgentChat: handoffMocks.navigateToAgentChat,
}));
vi.mock("@/lib/agent/one-conversation-session", () => ({
  useOneConversationSession: (
    selector: (state: {
      createHandoff: typeof handoffMocks.createHandoff;
    }) => unknown,
  ) => selector({ createHandoff: handoffMocks.createHandoff }),
}));

function renderSection(
  idTokenProvider = () => Promise.resolve("firebase-token"),
) {
  return render(
    createElement(GmailInformationRequestsSection, {
      userId: "owner",
      vaultKey: null,
      vaultOwnerToken: null,
      isConnected: true,
      idTokenProvider,
      onRequestVaultUnlock: vi.fn(),
    }),
  );
}

describe("personal Gmail information-request scope boundary", () => {
  beforeEach(() => {
    advanceVaultSessionEpoch();
    CacheService.getInstance().clear();
    gmailServiceMocks.getPreference.mockReset();
    gmailServiceMocks.setPreference.mockReset();
    gmailServiceMocks.list.mockReset();
    gmailServiceMocks.scanStream.mockReset();
    handoffMocks.createHandoff.mockReset();
    handoffMocks.navigateToAgentChat.mockReset();
    handoffMocks.push.mockReset();
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: false,
      retention: "metadata_only",
      disclosure: "Only new inbox messages are checked.",
    });
  });

  it("loads only on first activation and keeps the warm workspace across tab switches", async () => {
    const props = {
      userId: "owner", vaultKey: null, vaultOwnerToken: null, isConnected: true,
      idTokenProvider: () => Promise.resolve("firebase-token"),
      onRequestVaultUnlock: vi.fn(),
    };
    const view = render(createElement(GmailInformationRequestsSection, { ...props, active: false }));
    expect(gmailServiceMocks.getPreference).not.toHaveBeenCalled();
    view.rerender(createElement(GmailInformationRequestsSection, { ...props, active: true }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Unlock to start" })).toBeEnabled());
    expect(gmailServiceMocks.getPreference).toHaveBeenCalledTimes(1);
    view.rerender(createElement(GmailInformationRequestsSection, { ...props, active: false }));
    view.rerender(createElement(GmailInformationRequestsSection, { ...props, active: true }));
    expect(screen.getByRole("button", { name: "Unlock to start" })).toBeEnabled();
    expect(gmailServiceMocks.getPreference).toHaveBeenCalledTimes(1);
  });

  it("renders a warm remount immediately and shares concurrent cold reads", async () => {
    let resolve!: (value: unknown) => void;
    gmailServiceMocks.getPreference.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const first = renderSection();
    const second = renderSection();
    await waitFor(() => expect(gmailServiceMocks.getPreference).toHaveBeenCalledTimes(1));
    await act(async () => { resolve({ user_id: "owner", monitoring_enabled: false }); });
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Unlock to start" })).toHaveLength(2));
    first.unmount(); second.unmount();
    renderSection(() => new Promise(() => {}));
    expect(screen.getByRole("button", { name: "Unlock to start" })).toBeEnabled();
    expect(gmailServiceMocks.getPreference).toHaveBeenCalledTimes(1);
  });

  it("purges the display snapshot when the vault credential epoch changes", async () => {
    const view = renderSection();
    await waitFor(() => expect(screen.getByRole("button", { name: "Unlock to start" })).toBeEnabled());
    view.unmount();
    act(() => advanceVaultSessionEpoch());
    gmailServiceMocks.getPreference.mockReturnValueOnce(new Promise(() => {}));
    renderSection();
    expect(screen.queryByRole("button", { name: "Unlock to start" })).toBeNull();
    expect(screen.getByLabelText("Loading KYC workspace")).toBeVisible();
  });

  it("ends a hung read and never dispatches it after the deadline", async () => {
    vi.useFakeTimers();
    try {
      let release!: (value: string) => void;
      renderSection(() => new Promise(resolve => { release = resolve; }));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_001); });
      expect(screen.getByRole("alert")).toHaveTextContent("Inbox details couldn’t refresh");
      expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
      await act(async () => { release("late-token"); });
      expect(gmailServiceMocks.getPreference).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("accepts only one manifest-backed exact leaf segment", () => {
    expect(
      isExactDraftCandidate({
        scope: "attr.identity.address.postal_code",
        domain: "identity",
        label: "Postal code",
        segment_ids: ["address"],
      }),
    ).toBe(true);
  });

  it("projects an approved nested leaf without sibling private values", () => {
    const projected = projectDomainDataForScope({
      domain: "identity",
      scope: "attr.identity.address.postal_code",
      approvedPaths: ["address.postal_code"],
      domainData: {
        address: {
          postal_code: "10001",
          street: "1 Private Street",
          city: "New York",
        },
        passport_number: "private-passport-number",
      },
    });

    expect(projected).toEqual({
      identity: { address: { postal_code: "10001" } },
    });
  });

  it("rejects broad, malformed, and unbound scope candidates before PKM access", () => {
    expect(
      isExactDraftCandidate({
        scope: "attr.identity.*",
        domain: "identity",
        label: "Identity",
        segment_ids: ["identity"],
      }),
    ).toBe(false);
    expect(
      isExactDraftCandidate({
        scope: "attr.identity.address.postal_code",
        domain: "identity",
        label: "Postal code",
        segment_ids: [],
      }),
    ).toBe(false);
    expect(
      isExactDraftCandidate({
        scope: "attr.identity.address.*",
        domain: "identity",
        label: "Address",
        segment_ids: ["address"],
      }),
    ).toBe(false);
  });

  it("does not refetch monitoring preference when a parent recreates its token callback", async () => {
    const view = renderSection();

    await waitFor(() =>
      expect(gmailServiceMocks.getPreference).toHaveBeenCalledTimes(1),
    );
    view.rerender(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: null,
        vaultOwnerToken: null,
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    await waitFor(() => expect(screen.getByText("KYC requests")).toBeVisible());
    expect(gmailServiceMocks.getPreference).toHaveBeenCalledTimes(1);
  });

  it("shows the KYC workspace skeleton while monitoring state is still resolving", async () => {
    let resolvePreference!: (preference: {
      user_id: string;
      monitoring_enabled: boolean;
      retention: string;
    }) => void;
    gmailServiceMocks.getPreference.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePreference = resolve;
      }),
    );

    renderSection();

    expect(screen.getByText("KYC requests")).toBeVisible();
    expect(screen.getByLabelText("Loading KYC workspace")).toBeVisible();
    expect(screen.getByRole("status", { name: "Loading KYC requests" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Start monitoring" }),
    ).not.toBeInTheDocument();

    resolvePreference({
      user_id: "owner",
      monitoring_enabled: false,
      retention: "metadata_only",
    });

    expect(
      await screen.findByRole("button", { name: "Unlock to start" }),
    ).toBeVisible();
  });

  it.each([
    [true, /We turned KYC monitoring off because we couldn’t confirm it was for this Gmail account/],
    [false, /One checks emails for KYC requests/],
  ])("explains monitoring that was turned off for the owner: %s", async (needsRestart, copy) => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: false,
      needs_restart: needsRestart,
    });
    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );
    expect(await screen.findByText(copy)).toBeVisible();
    const start = screen.getByRole("button", { name: "Start monitoring" });
    await waitFor(() => expect(start).not.toBeDisabled());
    // Turning it back on is still a choice the owner confirms.
    fireEvent.click(start);
    expect(await screen.findByText("Start monitoring?")).toBeVisible();
    expect(gmailServiceMocks.setPreference).not.toHaveBeenCalled();
  });

  it("keeps the server's safe monitoring error visible after an enable attempt fails", async () => {
    gmailServiceMocks.setPreference.mockRejectedValue(
      new Error(
        "Personal Gmail monitoring is temporarily unavailable. Please try again.",
      ),
    );
    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    const start = await screen.findByRole("button", {
      name: "Start monitoring",
    });
    await waitFor(() => expect(start).not.toBeDisabled());
    fireEvent.click(start);
    fireEvent.click(
      await screen.findByRole("button", { name: "Start monitoring" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Personal Gmail monitoring is temporarily unavailable. Please try again.",
    );
  });

  it("closes the confirm dialog as soon as the preference saves, without waiting for the scan", async () => {
    // Regression: setMonitoring(true) used to await the whole inbox scan
    // (30-message classification, 40-60s) before resolving, and the confirm
    // dialog's .finally(() => setShowEnableConfirm(false)) was chained onto
    // that same promise -- so the dialog sat open with a static "Starting…"
    // label and no spinner for the entire scan, looking hung. The preference
    // save is fast; the scan is owned by the existing auto-scan effect and
    // has its own "Scanning emails: N" progress panel (used correctly by
    // "Check now"). The dialog must close the moment the preference saves.
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: false,
      retention: "metadata_only",
    });
    gmailServiceMocks.setPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    gmailServiceMocks.list.mockResolvedValue({
      workflows: [],
      next_offset: null,
      total_count: 0,
    });
    let resolveScan!: (value: unknown) => void;
    gmailServiceMocks.scanStream.mockImplementation(
      ({
        handlers,
      }: {
        handlers: { onProgress: (count: number) => void };
      }) =>
        new Promise((resolve) => {
          handlers.onProgress(1);
          resolveScan = resolve;
        }),
    );

    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        mailboxGrantRevision: "current-grant",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    const start = await screen.findByRole("button", {
      name: "Start monitoring",
    });
    await waitFor(() => expect(start).not.toBeDisabled());
    fireEvent.click(start);

    expect(await screen.findByText("Start monitoring?")).toBeVisible();
    fireEvent.click(
      await screen.findByRole("button", { name: "Start monitoring" }),
    );

    // The preference PATCH resolves quickly; the dialog closes on that
    // alone, not on the still-pending scan.
    await waitFor(() =>
      expect(screen.queryByText("Start monitoring?")).not.toBeInTheDocument(),
    );
    expect(gmailServiceMocks.setPreference).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true, mailboxGrantRevision: "current-grant",
    }));
    // The scan is still in flight here (resolveScan not called yet) -- its
    // progress panel, not a frozen dialog, is what the person now sees.
    expect(await screen.findByText("Scanning emails: 1")).toBeVisible();

    resolveScan({
      accepted: true,
      scanned_count: 1,
      unchanged_count: 0,
      matched_count: 0,
      failed_count: 0,
      workflow_ids: [],
    });
    expect(await screen.findByText("Gmail monitoring is on")).toBeVisible();
  });

  it("opens the private vault instead of issuing an invalid monitor opt-in", async () => {
    const onRequestVaultUnlock = vi.fn();
    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: null,
        vaultOwnerToken: null,
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock,
      }),
    );

    const unlock = await screen.findByRole("button", {
      name: "Unlock to start",
    });
    await waitFor(() => expect(unlock).not.toBeDisabled());
    fireEvent.click(unlock);

    await waitFor(() => expect(onRequestVaultUnlock).toHaveBeenCalledOnce());
    expect(gmailServiceMocks.setPreference).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Open your private vault before changing KYC monitoring.",
    );
  });

  it("retries an interrupted scan on return without repeating a completed scan", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({ user_id: "owner", monitoring_enabled: true });
    gmailServiceMocks.list.mockResolvedValue({ workflows: [], next_offset: null, total_count: 0 });
    gmailServiceMocks.scanStream.mockImplementationOnce(({ signal }: { signal: AbortSignal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true })),
    ).mockResolvedValue({ accepted: true, scanned_count: 0, matched_count: 0, unchanged_count: 0, failed_count: 0, workflow_ids: [] });
    const props = { userId: "owner", vaultKey: "vault-key", vaultOwnerToken: "owner-token", isConnected: true,
      idTokenProvider: () => Promise.resolve("firebase-token"), onRequestVaultUnlock: vi.fn() };
    const view = render(createElement(GmailInformationRequestsSection, { ...props, active: true }));
    await waitFor(() => expect(gmailServiceMocks.scanStream).toHaveBeenCalledTimes(1));
    view.rerender(createElement(GmailInformationRequestsSection, { ...props, active: false }));
    view.rerender(createElement(GmailInformationRequestsSection, { ...props, active: true }));
    await waitFor(() => expect(gmailServiceMocks.scanStream).toHaveBeenCalledTimes(2));
    await screen.findByText("Emails checked");
    expect(screen.queryByText("Cancelled")).not.toBeInTheDocument();
    view.rerender(createElement(GmailInformationRequestsSection, { ...props, active: false }));
    view.rerender(createElement(GmailInformationRequestsSection, { ...props, active: true }));
    expect(gmailServiceMocks.scanStream).toHaveBeenCalledTimes(2);
  });

  it("starts an incremental KYC scan when the unlocked KYC workspace opens", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    gmailServiceMocks.scanStream.mockImplementation(
      ({ handlers }: { handlers: { onProgress: (count: number) => void } }) => {
      handlers.onProgress(1);
      return Promise.resolve({
      accepted: true,
      scanned_count: 1,
      unchanged_count: 0,
      matched_count: 1,
      failed_count: 0,
      workflow_ids: ["request-1"],
      });
      },
    );
    gmailServiceMocks.list.mockResolvedValue({
      workflows: [],
      next_offset: null,
      total_count: 0,
    });

    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    await waitFor(() =>
      expect(gmailServiceMocks.scanStream).toHaveBeenCalledWith(expect.objectContaining({
        firebaseIdToken: "firebase-token",
        vaultOwnerToken: "vault-owner-token",
        maxResults: 30,
      })),
    );
    expect(await screen.findByText("Emails checked")).toBeVisible();
    expect(screen.getByText("KYC requests found")).toBeVisible();
    expect(screen.getAllByText("1")).toHaveLength(2);
    expect(screen.getByText("Gmail monitoring is on")).toBeVisible();
    expect(
      screen.queryByText(/We process new Inbox messages first/i),
    ).toBeNull();
    expect(
      screen.queryByText(/Processing up to 30 previously unprocessed/i),
    ).toBeNull();
  });

  it("shows a completed email count and a new KYC request before the scan finishes", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    let finishScan: (() => void) | null = null;
    gmailServiceMocks.scanStream.mockImplementation(
      ({ handlers }: {
        handlers: {
          onProgress: (count: number) => void;
          onRequest: (workflow: GmailInformationRequestWorkflow) => void;
        };
      }) =>
        new Promise((resolve) => {
          handlers.onProgress(2);
          handlers.onRequest({
            workflow_id: "request-2",
            status: "detected",
            gmail_thread_id: "thread-2",
            received_at: "2026-09-24T12:00:00.000Z",
            classification_confidence: 0.9,
            requested_field_labels: ["Passport number"],
            candidate_scopes: [],
            attachment_review_required: false,
          });
          finishScan = () =>
            resolve({
              accepted: true,
              scanned_count: 2,
              unchanged_count: 0,
              matched_count: 1,
              failed_count: 0,
              workflow_ids: ["request-2"],
            });
        }),
    );
    gmailServiceMocks.list.mockResolvedValue({
      workflows: [],
      next_offset: null,
      total_count: 0,
    });

    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    expect(await screen.findByText("Scanning emails: 2")).toBeVisible();
    expect(await screen.findByText("Passport number")).toBeVisible();
    expect(screen.getByRole("button", { name: "Check now" })).toBeDisabled();

    finishScan?.();
    expect(await screen.findByText("Emails checked")).toBeVisible();
  });

  it("keeps partial scan retries out of the owner-facing KYC screen", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    gmailServiceMocks.scanStream.mockImplementation(
      ({ handlers }: { handlers: { onProgress: (count: number) => void } }) => {
      handlers.onProgress(1);
      return Promise.resolve({
      accepted: true,
      scanned_count: 1,
      unchanged_count: 1,
      matched_count: 0,
      failed_count: 1,
      retry_pending: true,
      workflow_ids: [],
      });
      },
    );
    gmailServiceMocks.list.mockResolvedValue({
      workflows: [],
      next_offset: null,
      total_count: 0,
    });

    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    fireEvent.click(await screen.findByRole("button", { name: "Check now" }));

    await waitFor(() => expect(gmailServiceMocks.scanStream).toHaveBeenCalled());
    expect(
      screen.queryByText(/We couldn’t check \d+ emails?\. Try again/i),
    ).toBeNull();
    expect(
      screen.getByText("Emails checked").nextElementSibling,
    ).toHaveTextContent("1");
    expect(
      screen.getByText("KYC requests found").nextElementSibling,
    ).toHaveTextContent("0");
  });

  it("keeps the server's safe scan error visible", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    gmailServiceMocks.scanStream.mockRejectedValue(
      new Error("Personal Gmail monitoring is temporarily unavailable."),
    );
    gmailServiceMocks.list.mockResolvedValue({
      workflows: [],
      next_offset: null,
      total_count: 0,
    });

    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    fireEvent.click(await screen.findByRole("button", { name: "Check now" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Personal Gmail monitoring is temporarily unavailable.",
    );
  });

  it("confirms the metadata deletion before turning monitoring off", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    gmailServiceMocks.list.mockResolvedValue({
      workflows: [],
      next_offset: null,
      total_count: 0,
    });
    gmailServiceMocks.setPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: false,
      retention: "metadata_only",
    });

    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    const turnOff = await screen.findByRole("button", {
      name: /^Turn off$/,
    });
    await waitFor(() => expect(turnOff).toBeEnabled());
    fireEvent.click(turnOff);

    expect(await screen.findByText("Turn off monitoring?")).toBeVisible();
    expect(
      screen.getByText(/Your Gmail emails are not deleted/i),
    ).toBeVisible();
    expect(gmailServiceMocks.setPreference).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: "Turn off and delete activity" }),
    );
    await waitFor(() =>
      expect(gmailServiceMocks.setPreference).toHaveBeenCalledWith({
        userId: "owner",
        firebaseIdToken: "firebase-token",
        vaultOwnerToken: "vault-owner-token",
        enabled: false,
      }),
    );
  });

  it("loads verification activity with the request queue and keeps it separate", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    gmailServiceMocks.list.mockImplementation(({ view }: { view?: string }) =>
      Promise.resolve({
        workflows: [],
        next_offset: null,
        total_count: view === "activity" ? 1 : 0,
      }),
    );

    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    await screen.findByRole("tab", { name: "Active requests" });
    const activity = screen.getByRole("tab", { name: /^Activity/ });
    fireEvent.click(activity);
    fireEvent.click(activity);

    await waitFor(() =>
      expect(gmailServiceMocks.list).toHaveBeenCalledWith(
        expect.objectContaining({ view: "activity", limit: 100 }),
      ),
    );
    expect(
      gmailServiceMocks.list.mock.calls.filter(
        ([input]) => input.view === "activity",
      ),
    ).toHaveLength(2);
  });

  it("keeps request metadata in the queue and moves disclosure controls into review", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    gmailServiceMocks.list.mockResolvedValue({
      workflows: [
        {
          workflow_id: "request-1",
          status: "detected",
          gmail_thread_id: "thread-1",
          received_at: "2026-09-02T00:00:00.000Z",
          requested_field_labels: ["passport_number", "education_history"],
          candidate_scopes: [],
          attachment_review_required: false,
        },
      ],
      next_offset: null,
      total_count: 1,
    });

    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    expect(
      await screen.findByText("Passport number, Education history"),
    ).toBeVisible();
    expect(
      screen.queryByLabelText("Private information reply draft"),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Review" }));

    expect(await screen.findByText("Review request")).toBeVisible();
    expect(screen.getByRole("button", { name: "Open mail" })).toBeVisible();
  });

  it("opens the request the Feed selected on the KYC screen, and closing it returns to the queue", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    gmailServiceMocks.list.mockResolvedValue({
      workflows: [
        {
          workflow_id: "request-1",
          status: "detected",
          gmail_thread_id: "thread-1",
          received_at: "2026-09-02T00:00:00.000Z",
          requested_field_labels: ["passport_number", "education_history"],
          candidate_scopes: [],
          attachment_review_required: false,
        },
      ],
      next_offset: null,
      total_count: 1,
    });
    // The Feed hands over an owner- and session-bound id, then opens the KYC screen.
    selectKycRequestFromFeed("owner", "request-1");

    render(
      createElement(GmailInformationRequestsSection, {
        active: true,
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    // The request opens for review without another tap, and nothing has been sent or disclosed.
    expect(await screen.findByText("Review request")).toBeVisible();
    expect(takeFeedKycSelection("owner")).toBeNull();
    expect(handoffMocks.createHandoff).not.toHaveBeenCalled();

    // Back out of the review: the queue is still there with the same request.
    fireEvent.keyDown(screen.getByText("Review request"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByText("Review request")).toBeNull());
    expect(await screen.findByText("Passport number, Education history")).toBeVisible();
    expect(screen.getByRole("button", { name: "Review" })).toBeVisible();
  });

  it("does not open a request that was selected for another owner", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    gmailServiceMocks.list.mockResolvedValue({
      workflows: [
        {
          workflow_id: "request-1",
          status: "detected",
          gmail_thread_id: "thread-1",
          received_at: "2026-09-02T00:00:00.000Z",
          requested_field_labels: ["passport_number"],
          candidate_scopes: [],
          attachment_review_required: false,
        },
      ],
      next_offset: null,
      total_count: 1,
    });
    selectKycRequestFromFeed("someone-else", "request-1");

    render(
      createElement(GmailInformationRequestsSection, {
        active: true,
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    expect(await screen.findByText("Passport number")).toBeVisible();
    expect(screen.queryByText("Review request")).toBeNull();
  });

  it("requires a local field selection before drafting and never hands the request to chat", async () => {
    gmailServiceMocks.getPreference.mockResolvedValue({
      user_id: "owner",
      monitoring_enabled: true,
      retention: "metadata_only",
    });
    gmailServiceMocks.list.mockResolvedValue({
      workflows: [
        {
          workflow_id: "request-1",
          status: "detected",
          gmail_thread_id: "thread-1",
          received_at: "2026-09-02T00:00:00.000Z",
          requested_field_labels: ["Education"],
          candidate_scopes: [
            {
              scope: "attr.education.institution",
              domain: "education",
              label: "Education",
              segment_ids: ["institution"],
            },
          ],
          attachment_review_required: false,
        },
      ],
      next_offset: null,
      total_count: 1,
    });

    render(
      createElement(GmailInformationRequestsSection, {
        userId: "owner",
        vaultKey: "vault-key",
        vaultOwnerToken: "vault-owner-token",
        isConnected: true,
        idTokenProvider: () => Promise.resolve("firebase-token"),
        onRequestVaultUnlock: vi.fn(),
      }),
    );

    fireEvent.click(await screen.findByRole("button", { name: "Review" }));
    const prepare = await screen.findByRole("button", { name: "Prepare private draft" });
    expect(prepare).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Draft with One" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Available: Education" }));
    expect(prepare).toBeEnabled();
    expect(handoffMocks.createHandoff).not.toHaveBeenCalled();
    expect(handoffMocks.navigateToAgentChat).not.toHaveBeenCalled();
  });

  it("does not reuse a warm queue after a new grant for the same mailbox", async () => {
    const props = {
      userId: "owner", accountKey: "same-sub", vaultKey: "test-key",
      vaultOwnerToken: "test-owner", isConnected: true,
      idTokenProvider: () => Promise.resolve("firebase-token"), onRequestVaultUnlock: vi.fn(),
    };
    const view = render(createElement(GmailInformationRequestsSection, { ...props, mailboxGrantRevision: "first" }));
    await screen.findByRole("button", { name: "Start monitoring" });
    view.rerender(createElement(GmailInformationRequestsSection, { ...props, mailboxGrantRevision: "next" }));
    await waitFor(() => expect(gmailServiceMocks.getPreference).toHaveBeenCalledTimes(2));
    expect(gmailServiceMocks.scanStream).not.toHaveBeenCalled();
  });
});
