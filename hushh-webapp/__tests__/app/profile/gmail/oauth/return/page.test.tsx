import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  routerReplace: vi.fn(),
  searchParamsGet: vi.fn(),
  useAuth: vi.fn(),
  gmailReceiptsService: {
    completeConnect: vi.fn(),
    getStatus: vi.fn(),
    recordConsentFailure: vi.fn(),
    recordConnectCompletion: vi.fn(),
  },
  beginGmailOAuthCompletion: vi.fn(),
  failGmailOAuthCompletion: vi.fn(),
  primeConnectorStatus: vi.fn(),
  syncOnboardingJourney: vi.fn(),
  bootstrapState: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.routerReplace }),
  useSearchParams: () => ({
    get: mocks.searchParamsGet,
  }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: mocks.useAuth,
}));

vi.mock("@/lib/services/gmail-receipts-service", () => ({
  GmailReceiptsService: mocks.gmailReceiptsService,
}));

vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: {
    syncOnboardingJourney: mocks.syncOnboardingJourney,
    bootstrapState: mocks.bootstrapState,
    isSetupResolved: (state: { setupCompleted?: boolean } | null) =>
      state?.setupCompleted === true,
  },
}));

vi.mock("@/lib/profile/gmail-connector-store", () => ({
  beginGmailOAuthCompletion: mocks.beginGmailOAuthCompletion,
  failGmailOAuthCompletion: mocks.failGmailOAuthCompletion,
  primeConnectorStatus: mocks.primeConnectorStatus,
}));

vi.mock("@/components/app-ui/app-page-shell", () => ({
  AppPageShell: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  AppPageContentRegion: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/app-ui/hushh-loader", () => ({
  HushhLoader: ({ label }: { label: string }) => <div>{label}</div>,
}));

vi.mock("@hushh/morphy/ui/button", () => ({
  Button: ({
    children,
    onClick,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));

import ProfileGmailOAuthReturnPage from "@/app/one/profile/gmail/oauth/return/page";
import { rememberGmailConnectReturn } from "@/lib/profile/gmail-connect-return";

describe("ProfileGmailOAuthReturnPage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.searchParamsGet.mockReturnValue(null);
    mocks.useAuth.mockReturnValue({
      user: {
        uid: "user-123",
        getIdToken: vi.fn().mockResolvedValue("token-abc"),
      },
      userId: "user-123",
      loading: false,
    });
    mocks.gmailReceiptsService.completeConnect.mockResolvedValue({
      configured: true,
      connected: true,
      status: "connected",
      scope_csv: "gmail.readonly",
      last_sync_status: "idle",
      auto_sync_enabled: true,
      revoked: false,
    });
    mocks.gmailReceiptsService.getStatus.mockResolvedValue({
      configured: true,
      connected: true,
      status: "connected",
      scope_csv: "gmail.readonly",
      last_sync_status: "idle",
      auto_sync_enabled: true,
      revoked: false,
    });
    mocks.syncOnboardingJourney.mockResolvedValue(undefined);
    mocks.bootstrapState.mockResolvedValue(null);
    window.sessionStorage.clear();
    Object.defineProperty(window, "opener", {
      configurable: true,
      value: null,
    });
  });

  it("redirects back to Gmail receipts when the callback is replayed after a successful connection", async () => {
    mocks.gmailReceiptsService.completeConnect.mockRejectedValue(
      new Error("OAuth state expired"),
    );
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "code-123";
      if (key === "state") return "state-123";
      return null;
    });

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => {
      expect(mocks.gmailReceiptsService.getStatus).toHaveBeenCalledWith({
        idToken: "token-abc",
        userId: "user-123",
        force: true,
      });
    });

    await waitFor(() => {
      expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail");
    });

    expect(screen.queryByText("Gmail connection needs attention")).toBeNull();
  });

  it("uses live search params when the initial server props are empty", async () => {
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "live-code-123";
      if (key === "state") return "live-state-123";
      return null;
    });

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => {
      expect(mocks.gmailReceiptsService.completeConnect).toHaveBeenCalledWith({
        idToken: "token-abc",
        userId: "user-123",
        code: "live-code-123",
        state: "live-state-123",
      }, { recordTelemetry: false });
    });
  });

  it("opens Gmail immediately while a direct OAuth completion continues in memory", async () => {
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "slow-code";
      if (key === "state") return "slow-state";
      return null;
    });
    let resolveCompletion:
      | ((value: {
          configured: boolean;
          connected: boolean;
          status: string;
          scope_csv: string;
          last_sync_status: string;
          auto_sync_enabled: boolean;
          revoked: boolean;
        }) => void)
      | undefined;
    mocks.gmailReceiptsService.completeConnect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCompletion = resolve;
        }),
    );

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => {
      expect(mocks.beginGmailOAuthCompletion).toHaveBeenCalledWith("user-123");
      expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail");
    });

    expect(mocks.primeConnectorStatus).not.toHaveBeenCalled();
    resolveCompletion?.({
      configured: true,
      connected: true,
      status: "connected",
      scope_csv: "gmail.readonly gmail.send",
      last_sync_status: "queued",
      auto_sync_enabled: true,
      revoked: false,
    });
    await waitFor(() => expect(mocks.primeConnectorStatus).toHaveBeenCalled());
  });

  it("records one success when a timed-out completion is confirmed by reconciliation", async () => {
    vi.useFakeTimers();
    try {
      mocks.searchParamsGet.mockImplementation((key: string) => {
        if (key === "code") return "slow-code";
        if (key === "state") return "slow-state";
        return null;
      });
      mocks.gmailReceiptsService.completeConnect.mockImplementationOnce(
        () => new Promise(() => undefined),
      );

      render(<ProfileGmailOAuthReturnPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(35_000);
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(mocks.gmailReceiptsService.getStatus).toHaveBeenCalledWith({
        idToken: "token-abc",
        userId: "user-123",
        force: true,
      });
      expect(
        mocks.gmailReceiptsService.recordConnectCompletion,
      ).toHaveBeenCalledOnce();
      expect(
        mocks.gmailReceiptsService.recordConnectCompletion,
      ).toHaveBeenCalledWith("success");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not accept a read-only status as a completed send-permission upgrade", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(window, "close").mockImplementation(() => undefined);
      window.sessionStorage.setItem(
        "one_gmail_oauth_popup_attempt_v1",
        JSON.stringify({
          version: 1,
          attemptId: "gmail-send-upgrade",
          startedAt: Date.now(),
          ownerId: "user-123",
          purpose: "send",
        }),
      );
      mocks.searchParamsGet.mockImplementation((key: string) => {
        if (key === "code") return "slow-send-code";
        if (key === "state") return "slow-send-state";
        return null;
      });
      mocks.gmailReceiptsService.completeConnect.mockImplementationOnce(
        () => new Promise(() => undefined),
      );
      mocks.gmailReceiptsService.getStatus.mockResolvedValue({
        configured: true,
        connected: true,
        status: "connected",
        scope_csv: "gmail.readonly",
        send_permission_granted: false,
        auto_sync_enabled: true,
        revoked: false,
      });

      const view = render(<ProfileGmailOAuthReturnPage />);
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50_000);
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(
        mocks.gmailReceiptsService.recordConnectCompletion,
      ).toHaveBeenCalledExactlyOnceWith("error");
      expect(
        mocks.gmailReceiptsService.recordConnectCompletion,
      ).not.toHaveBeenCalledWith("success");
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("suppresses a late callback outcome after the authenticated owner changes", async () => {
    let resolveCompletion!: (value: {
      configured: boolean;
      connected: boolean;
      status: string;
      scope_csv: string;
      auto_sync_enabled: boolean;
      revoked: boolean;
    }) => void;
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "owner-a-code";
      if (key === "state") return "owner-a-state";
      return null;
    });
    mocks.gmailReceiptsService.completeConnect.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveCompletion = resolve;
      }),
    );
    const view = render(<ProfileGmailOAuthReturnPage />);
    await waitFor(() =>
      expect(mocks.gmailReceiptsService.completeConnect).toHaveBeenCalled(),
    );

    mocks.useAuth.mockReturnValue({
      user: {
        uid: "user-456",
        getIdToken: vi.fn().mockResolvedValue("token-def"),
      },
      userId: "user-456",
      loading: false,
    });
    view.rerender(<ProfileGmailOAuthReturnPage />);
    await act(async () => {
      resolveCompletion({
        configured: true,
        connected: true,
        status: "connected",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
      });
    });

    expect(
      mocks.gmailReceiptsService.recordConnectCompletion,
    ).not.toHaveBeenCalled();
  });

  it("suppresses a detached callback outcome after unmount", async () => {
    let resolveCompletion!: (value: {
      configured: boolean;
      connected: boolean;
      status: string;
      scope_csv: string;
      auto_sync_enabled: boolean;
      revoked: boolean;
    }) => void;
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "unmounted-code";
      if (key === "state") return "unmounted-state";
      return null;
    });
    mocks.gmailReceiptsService.completeConnect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCompletion = resolve;
        }),
    );
    const view = render(<ProfileGmailOAuthReturnPage />);
    await waitFor(() =>
      expect(mocks.gmailReceiptsService.completeConnect).toHaveBeenCalled(),
    );

    view.unmount();
    await act(async () => {
      resolveCompletion({
        configured: true,
        connected: true,
        status: "connected",
        scope_csv: "gmail.readonly",
        auto_sync_enabled: true,
        revoked: false,
      });
    });

    expect(
      mocks.gmailReceiptsService.recordConnectCompletion,
    ).not.toHaveBeenCalled();
  });

  it("returns a redacted terminal result to the retained Gmail popup opener", async () => {
    const opener = {
      closed: false,
      postMessage: vi.fn(),
    };
    const close = vi.spyOn(window, "close").mockImplementation(() => undefined);
    Object.defineProperty(window, "opener", {
      configurable: true,
      value: opener,
    });
    window.sessionStorage.setItem(
      "one_gmail_oauth_popup_attempt_v1",
      JSON.stringify({
        version: 1,
        attemptId: "gmail-popup-test",
        startedAt: Date.now(),
        ownerId: "user-123",
      }),
    );
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "popup-code";
      if (key === "state") return "popup-state";
      return null;
    });

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => {
      expect(opener.postMessage).toHaveBeenCalledWith(
        {
          schemaVersion: 1,
          type: "gmail_oauth_settlement",
          attemptId: "gmail-popup-test",
          outcome: "succeeded",
        },
        window.location.origin,
      );
    });
    expect(mocks.routerReplace).not.toHaveBeenCalled();
    await waitFor(() => expect(close).toHaveBeenCalled());
  });

  it("settles a setup-originated Gmail callback at its terminal acknowledgement", async () => {
    window.sessionStorage.setItem(
      "one_onboarding_connector_intent_v1",
      JSON.stringify({
        version: 1,
        capability: "gmail",
        returnTo: "/one/setup",
        correlationId: "connector-test",
        startedAt: Date.now(),
      }),
    );
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "code-setup";
      if (key === "state") return "state-setup";
      return null;
    });
    mocks.bootstrapState.mockResolvedValue({
      setupCompleted: false,
      onboardingPhase: "external_connector",
      onboardingActiveCapability: "gmail",
      onboardingCallbackState: "pending",
      onboardingCallbackAttemptId: "connector-test",
      onboardingJourneyUpdatedAt: 123,
    });

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => {
      expect(mocks.syncOnboardingJourney).toHaveBeenCalledWith({
        userId: "user-123",
        phase: "capability_setup",
        activeCapability: "gmail",
        callbackState: "succeeded",
        expectedJourneyUpdatedAt: 123,
        expectedCallbackAttemptId: "connector-test",
      });
      expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail");
    });
    expect(
      window.sessionStorage.getItem("one_onboarding_connector_intent_v1"),
    ).toBeNull();
  });

  it("opens Gmail before a slow setup acknowledgement finishes", async () => {
    window.sessionStorage.setItem(
      "one_onboarding_connector_intent_v1",
      JSON.stringify({
        version: 1,
        capability: "gmail",
        returnTo: "/one/setup",
        correlationId: "connector-slow-setup",
        startedAt: Date.now(),
      }),
    );
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "code-slow-setup";
      if (key === "state") return "state-slow-setup";
      return null;
    });
    const pendingJourney = {
      setupCompleted: false,
      onboardingPhase: "external_connector",
      onboardingActiveCapability: "gmail",
      onboardingCallbackState: "pending",
      onboardingCallbackAttemptId: "connector-slow-setup",
      onboardingJourneyUpdatedAt: 456,
    };
    let resolveJourney: ((value: typeof pendingJourney) => void) | undefined;
    mocks.bootstrapState
      .mockImplementationOnce(
        () =>
          new Promise<typeof pendingJourney>((resolve) => {
            resolveJourney = resolve;
          }),
      )
      .mockResolvedValue(pendingJourney);

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => {
      expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail");
    });
    expect(mocks.syncOnboardingJourney).not.toHaveBeenCalled();

    resolveJourney?.(pendingJourney);
    await waitFor(() => {
      expect(mocks.syncOnboardingJourney).toHaveBeenCalledWith({
        userId: "user-123",
        phase: "capability_setup",
        activeCapability: "gmail",
        callbackState: "succeeded",
        expectedJourneyUpdatedAt: 456,
        expectedCallbackAttemptId: "connector-slow-setup",
      });
    });
  });

  it("recovers setup acknowledgement from the durable journey when the browser correlation is missing", async () => {
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "code-setup-ios";
      if (key === "state") return "state-setup-ios";
      return null;
    });
    mocks.bootstrapState.mockResolvedValue({
      setupCompleted: false,
      onboardingPhase: "external_connector",
      onboardingActiveCapability: "gmail",
      onboardingCallbackState: "pending",
      onboardingCallbackAttemptId: "connector-ios-durable",
      onboardingJourneyUpdatedAt: 789,
    });

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => {
      expect(mocks.gmailReceiptsService.completeConnect).toHaveBeenCalledWith({
        idToken: "token-abc",
        userId: "user-123",
        code: "code-setup-ios",
        state: "state-setup-ios",
      }, { recordTelemetry: false });
      expect(mocks.syncOnboardingJourney).toHaveBeenCalledWith({
        userId: "user-123",
        phase: "capability_setup",
        activeCapability: "gmail",
        callbackState: "succeeded",
        expectedJourneyUpdatedAt: 789,
        expectedCallbackAttemptId: "connector-ios-durable",
      });
      expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail");
    });
  });

  it("recovers setup acknowledgement when browser session storage is unavailable", async () => {
    const sessionStorageDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "sessionStorage",
    );
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("sessionStorage unavailable");
      },
    });
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "code-setup-storage-blocked";
      if (key === "state") return "state-setup-storage-blocked";
      return null;
    });
    mocks.bootstrapState.mockResolvedValue({
      setupCompleted: false,
      onboardingPhase: "external_connector",
      onboardingActiveCapability: "gmail",
      onboardingCallbackState: "pending",
      onboardingCallbackAttemptId: "connector-storage-blocked",
      onboardingJourneyUpdatedAt: 987,
    });

    try {
      render(<ProfileGmailOAuthReturnPage />);

      await waitFor(() => {
        expect(mocks.gmailReceiptsService.completeConnect).toHaveBeenCalledWith(
          {
            idToken: "token-abc",
            userId: "user-123",
            code: "code-setup-storage-blocked",
            state: "state-setup-storage-blocked",
          },
          { recordTelemetry: false },
        );
        expect(mocks.syncOnboardingJourney).toHaveBeenCalledWith({
          userId: "user-123",
          phase: "capability_setup",
          activeCapability: "gmail",
          callbackState: "succeeded",
          expectedJourneyUpdatedAt: 987,
          expectedCallbackAttemptId: "connector-storage-blocked",
        });
        expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail");
      });
    } finally {
      if (sessionStorageDescriptor) {
        Object.defineProperty(window, "sessionStorage", sessionStorageDescriptor);
      }
    }
  });

  it.each(["access_denied", "private_provider_error"])(
    "keeps Gmail and Google Calendar distinct and redacts %s in the popup and opener",
    async (error) => {
      const opener = { closed: false, postMessage: vi.fn() };
      const close = vi.spyOn(window, "close").mockImplementation(() => undefined);
      Object.defineProperty(window, "opener", { configurable: true, value: opener });
      window.sessionStorage.setItem("one_gmail_oauth_popup_attempt_v1", JSON.stringify({
        version: 1, attemptId: "gmail-calendar-test", startedAt: Date.now(),
        ownerId: "user-123", presentation: "calendar", purpose: "send",
      }));
      mocks.searchParamsGet.mockImplementation((key: string) =>
        key === "error" ? error : key === "error_description" ? "secret-provider-detail" : null,
      );
      render(<ProfileGmailOAuthReturnPage />);
      await screen.findByRole("heading", { name: "Gmail sign-in for Google Calendar" });
      expect(document.body.textContent).not.toMatch(/access_denied|private_provider_error|secret-provider-detail/);
      expect(opener.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        outcome: error === "access_denied" ? "cancelled" : "failed",
        message: expect.stringContaining("Gmail"),
      }), window.location.origin);
      expect(JSON.stringify(opener.postMessage.mock.calls)).not.toMatch(/access_denied|private_provider_error|secret-provider-detail/);
      expect(mocks.gmailReceiptsService.completeConnect).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Back to Google Calendar" }));
      expect(mocks.routerReplace).toHaveBeenCalledWith("/one/calendar");
      await waitFor(() => expect(close).toHaveBeenCalled());
    },
  );

  it("keeps an exchange exception out of the background Gmail handoff", async () => {
    mocks.searchParamsGet.mockImplementation((key: string) =>
      key === "code" || key === "state" ? "synthetic" : null,
    );
    mocks.gmailReceiptsService.completeConnect.mockRejectedValueOnce(new Error("private_provider_detail"));
    render(<ProfileGmailOAuthReturnPage />);
    await waitFor(() => expect(mocks.failGmailOAuthCompletion).toHaveBeenCalledWith(
      "user-123", "We couldn’t verify Gmail access. Try signing in again.",
    ));
    expect(mocks.primeConnectorStatus).not.toHaveBeenCalled();
  });

  it.each([
    { revoked: true },
    { needs_reauth: true },
    { connection_state: "needs_reauth" },
    { status: "error" },
    { configured: false },
  ])("does not accept contradictory Gmail status %o", async (overrides) => {
    mocks.searchParamsGet.mockImplementation((key: string) =>
      key === "code" || key === "state" ? "synthetic" : null,
    );
    mocks.gmailReceiptsService.completeConnect.mockResolvedValueOnce({
      configured: true, connected: true, status: "connected", revoked: false, ...overrides,
    });
    render(<ProfileGmailOAuthReturnPage />);
    await waitFor(() => expect(mocks.failGmailOAuthCompletion).toHaveBeenCalledOnce());
    expect(mocks.primeConnectorStatus).not.toHaveBeenCalled();
  });

  it("does not settle setup when no pending Gmail callback exists", async () => {
    mocks.bootstrapState.mockResolvedValue({
      setupCompleted: false,
      onboardingActiveCapability: "gmail",
    });
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "error") return "access_denied";
      return null;
    });

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => expect(screen.getByText("Gmail connection needs attention")).toBeTruthy());
    expect(mocks.gmailReceiptsService.recordConsentFailure).toHaveBeenCalledWith(
      { code: "USER_CANCELLED" },
      "user-123",
    );
    expect(mocks.syncOnboardingJourney).not.toHaveBeenCalled();
    expect(screen.getByText("Gmail connection needs attention")).toBeTruthy();
  });

  it("does not mark a callback without the matching browser correlation", async () => {
    mocks.bootstrapState.mockResolvedValue({
      setupCompleted: false,
      onboardingActiveCapability: "gmail",
    });

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => expect(screen.getByText("Gmail connection needs attention")).toBeTruthy());
    expect(mocks.gmailReceiptsService.recordConsentFailure).toHaveBeenCalledWith(
      { code: "MALFORMED_CALLBACK" },
      "user-123",
    );
    expect(screen.getByText("We couldn’t verify Gmail access. Try signing in again.")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/OAuth|code or state/);
    expect(mocks.syncOnboardingJourney).not.toHaveBeenCalled();
  });

  it("does not attribute an earlier owner's provider failure to the active owner", async () => {
    const closeSpy = vi
      .spyOn(window, "close")
      .mockImplementation(() => undefined);
    window.sessionStorage.setItem(
      "one_gmail_oauth_popup_attempt_v1",
      JSON.stringify({
        version: 1,
        attemptId: "gmail-previous-owner",
        startedAt: Date.now(),
        ownerId: "previous-owner",
        purpose: "read",
      }),
    );
    mocks.searchParamsGet.mockImplementation((key: string) =>
      key === "error" ? "access_denied" : null,
    );

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => expect(window.sessionStorage.getItem(
      "one_gmail_oauth_popup_attempt_v1",
    )).toBeNull());
    await waitFor(() => expect(closeSpy).toHaveBeenCalled());
    expect(mocks.gmailReceiptsService.recordConsentFailure).not.toHaveBeenCalled();
    expect(mocks.syncOnboardingJourney).not.toHaveBeenCalled();
  });

  it("keeps connector success authoritative when the journey echo fails", async () => {
    window.sessionStorage.setItem(
      "one_onboarding_connector_intent_v1",
      JSON.stringify({
        version: 1,
        capability: "gmail",
        returnTo: "/one/setup",
        correlationId: "connector-test",
        startedAt: Date.now(),
      }),
    );
    mocks.searchParamsGet.mockImplementation((key: string) => {
      if (key === "code") return "code-setup";
      if (key === "state") return "state-setup";
      return null;
    });
    mocks.syncOnboardingJourney.mockRejectedValue(
      new Error("journey unavailable"),
    );
    mocks.bootstrapState.mockResolvedValue({
      setupCompleted: false,
      onboardingPhase: "external_connector",
      onboardingActiveCapability: "gmail",
      onboardingCallbackState: "pending",
      onboardingCallbackAttemptId: "connector-test",
      onboardingJourneyUpdatedAt: 123,
    });

    render(<ProfileGmailOAuthReturnPage />);

    await waitFor(() => {
      expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail");
    });
    expect(screen.queryByText("Gmail connection needs attention")).toBeNull();
    expect(
      window.sessionStorage.getItem("one_onboarding_connector_intent_v1"),
    ).toBeNull();
  });

  describe("where a full-page sign-in returns to", () => {
    const KYC_MARK = "hushh.gmail.connect_return.v1";
    const withCallback = () =>
      mocks.searchParamsGet.mockImplementation((key: string) => {
        if (key === "code") return "code-123";
        if (key === "state") return "state-123";
        return null;
      });
    const setupIntent = () =>
      window.sessionStorage.setItem(
        "one_onboarding_connector_intent_v1",
        JSON.stringify({
          version: 1,
          capability: "gmail",
          returnTo: "/one/setup",
          correlationId: "connector-test",
          startedAt: Date.now(),
        }),
      );

    it("brings a connection started from KYC back to KYC, and uses the mark once", async () => {
      rememberGmailConnectReturn("user-123", "/one/kyc");
      withCallback();

      render(<ProfileGmailOAuthReturnPage />);

      await waitFor(() => expect(mocks.routerReplace).toHaveBeenCalledWith("/one/kyc"));
      expect(mocks.routerReplace).not.toHaveBeenCalledWith("/one/gmail");
      expect(window.sessionStorage.getItem(KYC_MARK)).toBeNull();
    });

    it("brings a connection started from KYC back to KYC when the callback is confirmed by a status read", async () => {
      rememberGmailConnectReturn("user-123", "/one/kyc");
      mocks.gmailReceiptsService.completeConnect.mockRejectedValue(new Error("OAuth state expired"));
      withCallback();

      render(<ProfileGmailOAuthReturnPage />);

      await waitFor(() => expect(mocks.routerReplace).toHaveBeenCalledWith("/one/kyc"));
      expect(mocks.routerReplace).not.toHaveBeenCalledWith("/one/gmail");
    });

    it("keeps a connection started from Mail on Mail", async () => {
      withCallback();

      render(<ProfileGmailOAuthReturnPage />);

      await waitFor(() => expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail"));
      expect(mocks.routerReplace).not.toHaveBeenCalledWith("/one/kyc");
    });

    it("keeps setup's return and acknowledgement for a connection started from onboarding, even beside a KYC mark", async () => {
      setupIntent();
      rememberGmailConnectReturn("user-123", "/one/kyc");
      withCallback();
      mocks.bootstrapState.mockResolvedValue({
        setupCompleted: false,
        onboardingPhase: "external_connector",
        onboardingActiveCapability: "gmail",
        onboardingCallbackState: "pending",
        onboardingCallbackAttemptId: "connector-test",
        onboardingJourneyUpdatedAt: 123,
      });

      render(<ProfileGmailOAuthReturnPage />);

      await waitFor(() => {
        expect(mocks.syncOnboardingJourney).toHaveBeenCalledWith(
          expect.objectContaining({ phase: "capability_setup", callbackState: "succeeded" }),
        );
        expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail");
      });
      expect(mocks.routerReplace).not.toHaveBeenCalledWith("/one/kyc");
    });

    it("ignores a KYC mark that belongs to another owner, has expired, or names another place", async () => {
      for (const mark of [
        { ownerId: "someone-else", returnTo: "/one/kyc", startedAt: Date.now() },
        { ownerId: "user-123", returnTo: "/one/kyc", startedAt: Date.now() - 16 * 60 * 1000 },
        { ownerId: "user-123", returnTo: "https://evil.example/one/kyc", startedAt: Date.now() },
      ]) {
        mocks.routerReplace.mockClear();
        window.sessionStorage.setItem(KYC_MARK, JSON.stringify({ version: 1, ...mark }));
        withCallback();

        const view = render(<ProfileGmailOAuthReturnPage />);

        await waitFor(() => expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail"));
        expect(mocks.routerReplace).not.toHaveBeenCalledWith("/one/kyc");
        expect(window.sessionStorage.getItem(KYC_MARK)).toBeNull();
        view.unmount();
      }
    });

    it("offers Back to KYC after a refused sign-in that started from KYC, and Back to Gmail otherwise", async () => {
      rememberGmailConnectReturn("user-123", "/one/kyc");
      mocks.searchParamsGet.mockImplementation((key: string) => (key === "error" ? "access_denied" : null));

      const kyc = render(<ProfileGmailOAuthReturnPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Back to KYC" }));
      expect(mocks.routerReplace).toHaveBeenCalledWith("/one/kyc");
      expect(window.sessionStorage.getItem(KYC_MARK)).toBeNull();
      kyc.unmount();

      mocks.routerReplace.mockClear();
      render(<ProfileGmailOAuthReturnPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Back to Gmail" }));
      expect(mocks.routerReplace).toHaveBeenCalledWith("/one/gmail");
      expect(screen.queryByRole("button", { name: "Back to KYC" })).toBeNull();
    });
  });
});
