// @vitest-environment jsdom

import { act, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RetainedPrimaryTabDeck } from "@/components/app-ui/retained-primary-tab-deck";
import type { PreVaultUserState } from "@/lib/services/pre-vault-user-state-service";

const fixture = vi.hoisted(() => {
  const user = { uid: "owner-1" };
  const session = { userId: "owner-1", isSessionCurrent: vi.fn(() => true) };
  return {
    pathname: "/",
    user,
    session,
    capture: () => session,
    router: { push: vi.fn(), replace: vi.fn() },
    cachedState: null as Partial<PreVaultUserState> | null,
    persistentResolved: false,
    bootstrapState: vi.fn(),
    updatePreVaultState: vi.fn(),
    markOneRuntimeChoice: vi.fn(),
    hasOneRuntimeChoice: vi.fn(),
    hasOneCloudProject: vi.fn(),
    selectHostedCloud: vi.fn(),
    finalizeSensitive: vi.fn(),
    finalizeFinance: vi.fn(),
    postUnlockSync: vi.fn(),
    migrateBuffer: vi.fn(),
    primeResolved: vi.fn(),
    cachedIdentity: vi.fn(),
    refreshIdentity: vi.fn(),
    hasFinanceIntent: vi.fn(),
  };
});

vi.mock("next/navigation", () => ({
  usePathname: () => fixture.pathname,
  useRouter: () => fixture.router,
}));

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: { ...actual.Capacitor, isNativePlatform: () => false },
  };
});

vi.mock("@/lib/referral/use-redeem-referral-attribution", () => ({
  useRedeemReferralAttribution: () => undefined,
}));
vi.mock("@/components/vault/vault-lock-guard", () => ({
  VaultLockGuard: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/auth/phone-mandate-guard", () => ({
  PhoneMandateGuard: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/app-ui/native-test-beacon", () => ({
  NativeTestBeacon: () => null,
}));
vi.mock("@/components/connections/hussh-pods-cloud-card", () => ({
  SandboxCutoverStatusPill: () => null,
}));
vi.mock("@/components/feed/feed-push-prompt", () => ({
  OneAppNotificationBanner: () => null,
}));
vi.mock("@/components/observability/location-funnel-observer", () => ({
  LocationFunnelObserver: () => null,
  LocationVaultUnlockedObserver: () => null,
}));
vi.mock("@hushh/morphy/ui/infinity-scroll-edge", () => ({
  requestInfinityScrollScan: vi.fn(),
}));
vi.mock("@/components/app-ui/hushh-loader", () => ({
  HushhLoader: ({ label }: { label: string }) => <div data-testid="hushh-loader">{label}</div>,
}));
vi.mock("@/components/vault/vault-unlock-dialog", () => ({
  VaultUnlockDialog: () => <div data-testid="vault-create-dialog">Create vault</div>,
}));
vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({
    user: fixture.user,
    userId: fixture.user.uid,
    loading: false,
    phoneNumber: "+15551234567",
    sessionVerificationRequired: false,
    retrySessionVerification: vi.fn(),
    signOut: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: fixture.user,
    userId: fixture.user.uid,
    loading: false,
    phoneNumber: "+15551234567",
    sessionVerificationRequired: false,
    retrySessionVerification: vi.fn(),
    signOut: vi.fn(),
  }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    vaultKey: "vault-key",
    vaultOwnerToken: "owner-token",
    isVaultUnlocked: true,
  }),
}));
vi.mock("@/lib/finance-sharing/use-finance-share-context", () => ({
  useFinanceShareContext: () => ({ capture: fixture.capture }),
}));
vi.mock("@/lib/finance-sharing/portfolio-review-authorization", () => ({
  authorizeSelectedPortfolioReview: vi.fn(),
}));
vi.mock("@/lib/one/owner-cloud", () => ({
  isPooledSandboxSwitchAvailable: () => false,
}));
vi.mock("@/lib/one/setup-runtime-readiness", () => ({
  hasStoredAiKey: async () => true,
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { selectHostedCloud: fixture.selectHostedCloud },
}));
vi.mock("@/lib/services/account-identity-service", () => ({
  AccountIdentityService: {
    peekCachedIdentity: fixture.cachedIdentity,
    refreshCurrentUserIdentity: fixture.refreshIdentity,
    hasVerifiedPhone: (data?: { phone_verified?: boolean }) => Boolean(data?.phone_verified),
  },
}));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: {
    getCachedBootstrapState: () => fixture.cachedState,
    bootstrapState: fixture.bootstrapState,
    updatePreVaultState: fixture.updatePreVaultState,
    markOneRuntimeChoice: fixture.markOneRuntimeChoice,
    hasOneRuntimeChoice: fixture.hasOneRuntimeChoice,
    hasOneCloudProject: fixture.hasOneCloudProject,
    isSetupResolved: (state: Partial<PreVaultUserState>) => state.setupCompleted === true,
  },
}));
vi.mock("@/lib/services/one-setup-completion-hint-service", () => ({
  OneSetupCompletionHintService: {
    isResolved: () => fixture.persistentResolved,
    hydrateFromNative: vi.fn(async () => fixture.persistentResolved),
  },
}));
vi.mock("@/lib/services/pre-vault-sensitive-draft-service", () => ({
  PreVaultSensitiveDraftService: {
    finalizeForVault: fixture.finalizeSensitive,
    hasFinanceIntent: fixture.hasFinanceIntent,
  },
}));
vi.mock("@/lib/services/finance-setup-draft-service", () => ({
  FinanceSetupDraftService: { finalizeForVault: fixture.finalizeFinance },
}));
vi.mock("@/lib/services/post-unlock-sync-service", () => ({
  PostUnlockSyncService: { run: fixture.postUnlockSync },
}));
vi.mock("@/lib/services/onboarding-buffer-migration-service", () => ({
  migrateOnboardingBuffer: fixture.migrateBuffer,
}));
vi.mock("@/lib/services/one-setup-exit-service", () => ({
  primeOneSetupResolved: fixture.primeResolved,
}));
vi.mock("@/lib/connections/gemini-runtime-configuration", () => ({
  notifyGeminiRuntimeConfigurationChanged: vi.fn(),
}));
vi.mock("@/components/agent/agent-chat-workspace", () => ({
  AgentChatWorkspace: () => <div data-testid="retained-chat-surface">Chat Workspace</div>,
}));
vi.mock("@/app/one/page", () => ({
  default: () => <div data-testid="retained-one-surface">One Dashboard</div>,
}));
vi.mock("@/app/connect/page-client", () => ({
  default: () => <div data-testid="retained-connect-surface">Connect Workspace</div>,
}));
vi.mock("@/components/feed/feed-funding-detail", () => ({
  FeedWithRecordDetail: () => <div data-testid="retained-feed-surface">Feed Workspace</div>,
}));

describe("RetainedPrimaryTabDeck + ProtectedChatEntry + OnboardingJourneyGuard integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.pathname = "/";
    window.history.replaceState(null, "", "/");
    fixture.persistentResolved = false;
    fixture.session.isSessionCurrent.mockReturnValue(true);
    fixture.cachedIdentity.mockReturnValue(null);
    fixture.hasFinanceIntent.mockReturnValue(false);
    fixture.hasOneCloudProject.mockReturnValue(true);
    fixture.hasOneRuntimeChoice.mockReturnValue(true);
    fixture.migrateBuffer.mockResolvedValue({ remainingIds: [] });
    fixture.cachedState = {
      setupCompleted: false,
      phoneVerified: true,
      hasVault: true,
      oneRuntimeSetupChoice: "hushh_managed_vertex",
      onboardingCallbackState: "none",
      onboardingJourneyVersion: 1,
      onboardingPhase: "setup_hub",
    };
    fixture.bootstrapState.mockImplementation(async () => fixture.cachedState);
    fixture.updatePreVaultState.mockImplementation(async (_uid: string, patch: Partial<PreVaultUserState>) => {
      fixture.cachedState = {
        ...fixture.cachedState,
        ...patch,
        setupCompleted: true,
        hasVault: true,
      };
      return fixture.cachedState;
    });
    fixture.primeResolved.mockImplementation(() => {
      fixture.persistentResolved = true;
    });
  });

  it("completes setup inside the retained Chat slot on /?return_to=%2Fone and admits /one without looping", async () => {
    fixture.pathname = "/";
    window.history.replaceState(null, "", "/?return_to=%2Fone");

    const view = render(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="chat"
        ownerId="owner-1"
        chatReturnTo="/one"
        showFeedNotificationBanner={false}
        showNotificationPermissionDialog={false}
      />,
    );

    await waitFor(() => {
      expect(fixture.updatePreVaultState).toHaveBeenCalledWith(
        "owner-1",
        expect.objectContaining({
          setupCompleted: true,
          onboardingPhase: "root_completion",
        }),
      );
    });
    await waitFor(() => {
      expect(fixture.router.replace).toHaveBeenCalledWith("/one");
    });
    expect(fixture.primeResolved).toHaveBeenCalledOnce();

    // Simulate App Router completing the transition to /one (dashboard slot).
    fixture.router.replace.mockClear();
    fixture.pathname = "/one";
    window.history.replaceState(null, "", "/one");
    view.rerender(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="dashboard"
        ownerId="owner-1"
        chatReturnTo={null}
        showFeedNotificationBanner={false}
        showNotificationPermissionDialog={false}
      />,
    );

    expect(await screen.findByTestId("retained-one-surface")).toBeVisible();
    expect(fixture.router.replace).not.toHaveBeenCalled();

    // Returning to Chat (/) must open immediately with zero loader flash because
    // setup already settled and ProtectedChatEntry marked ready=true.
    fixture.pathname = "/";
    window.history.replaceState(null, "", "/");
    view.rerender(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="chat"
        ownerId="owner-1"
        chatReturnTo={null}
        showFeedNotificationBanner={false}
        showNotificationPermissionDialog={false}
      />,
    );
    expect(await screen.findByTestId("retained-chat-surface")).toBeVisible();
    expect(screen.queryByTestId("hushh-loader")).toBeNull();
    view.unmount();
  });

  it("completes setup on / with no return_to right after vault unlock and reveals Chat", async () => {
    const view = render(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="chat"
        ownerId="owner-1"
        chatReturnTo={null}
        showFeedNotificationBanner={false}
        showNotificationPermissionDialog={false}
      />,
    );

    expect(await screen.findByTestId("retained-chat-surface")).toBeVisible();
    expect(fixture.updatePreVaultState).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        setupCompleted: true,
        onboardingPhase: "root_completion",
      }),
    );
    expect(fixture.primeResolved).toHaveBeenCalledOnce();
    expect(fixture.router.replace).not.toHaveBeenCalled();
    view.unmount();
  });

  it("initializes synchronously ready on Frame 0 for an already-settled owner with zero loader flash or writes", async () => {
    fixture.persistentResolved = true;
    fixture.cachedState = {
      setupCompleted: true,
      phoneVerified: true,
      hasVault: true,
      oneRuntimeSetupChoice: "hushh_managed_vertex",
      onboardingCallbackState: "none",
      onboardingJourneyVersion: 1,
      onboardingPhase: "root_completion",
    };

    const view = render(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="chat"
        ownerId="owner-1"
        chatReturnTo={null}
        showFeedNotificationBanner={false}
        showNotificationPermissionDialog={false}
      />,
    );

    // Wait only for the lazy AgentChatWorkspace chunk; ProtectedChatEntry itself
    // must never mount HushhLoader or trigger bootstrap/update calls.
    expect(await screen.findByTestId("retained-chat-surface")).toBeVisible();
    expect(screen.queryByTestId("hushh-loader")).toBeNull();
    expect(fixture.bootstrapState).not.toHaveBeenCalled();
    expect(fixture.updatePreVaultState).not.toHaveBeenCalled();
    expect(fixture.router.replace).not.toHaveBeenCalled();

    // Switch to Dashboard and back to Chat without losing retained state.
    act(() => {
      fixture.pathname = "/one";
      window.history.replaceState(null, "", "/one");
      view.rerender(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="dashboard"
          ownerId="owner-1"
          chatReturnTo={null}
          showFeedNotificationBanner={false}
          showNotificationPermissionDialog={false}
        />,
      );
    });
    expect(await screen.findByTestId("retained-one-surface")).toBeVisible();

    act(() => {
      fixture.pathname = "/";
      window.history.replaceState(null, "", "/");
      view.rerender(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="chat"
          ownerId="owner-1"
          chatReturnTo={null}
          showFeedNotificationBanner={false}
          showNotificationPermissionDialog={false}
        />,
      );
    });
    expect(screen.getByTestId("retained-chat-surface")).toBeVisible();
    expect(screen.queryByTestId("hushh-loader")).toBeNull();
    view.unmount();
  });
});
