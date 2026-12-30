import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  config: { enabled: false, autoReviewerLogin: false },
  web: true,
  google: vi.fn(),
  apple: vi.fn(),
  microsoft: vi.fn(),
  toastError: vi.fn(),
  noop: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: state.noop, replace: state.noop }),
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("next/link", () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/lib/testing/native-test", () => ({
  useNativeTestConfig: () => state.config,
  getNativeTestConfig: () => state.config,
}));
vi.mock("@/lib/testing/local-reviewer-auth", () => ({
  resolveLocalReviewerCredentials: () => null,
}));
vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({
    user: null,
    userId: null,
    loading: false,
    beginPostAuthSettlement: state.noop,
    admitPostAuthSettlement: state.noop,
    completePostAuthSettlement: state.noop,
  }),
}));
vi.mock("@/lib/progress/step-progress-context", () => ({
  useStepProgress: () => ({
    registerSteps: state.noop,
    completeStep: state.noop,
    reset: state.noop,
  }),
}));
vi.mock("@/lib/services/auth-service", () => ({
  AuthService: {
    signInWithGoogle: state.google,
    signInWithApple: state.apple,
    signInWithMicrosoft: state.microsoft,
    canRequestInitialGoogleContacts: () => false,
  },
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    emailAuthRequest: async () => ({ enabled: false }),
    getAppReviewModeConfig: async () => ({ enabled: false }),
  },
}));
vi.mock("@/lib/services/legal-acceptance-service", () => ({
  LegalAcceptanceService: { recordSignInAcceptance: state.noop },
}));
vi.mock("@/lib/services/post-auth-route-service", () => ({
  PostAuthRouteService: { resolveAfterLogin: state.noop },
}));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: { syncOnboardingJourney: async () => undefined },
}));
vi.mock("@/lib/services/onboarding-route-cookie", () => ({
  isOnboardingFlowActiveCookieEnabled: () => false,
  setOnboardingFlowActiveCookie: state.noop,
  setOnboardingRequiredCookie: state.noop,
}));
vi.mock("@/lib/capacitor/platform", () => ({
  isAndroid: () => false,
  isWeb: () => state.web,
}));
vi.mock("@hushh/morphy/ui/morphy", () => ({
  morphyToast: { error: state.toastError },
}));
vi.mock("@hushh/morphy/ui", () => ({ Icon: () => null }));
vi.mock("@hushh/morphy/ui/hushh-mark", () => ({ HushhMark: () => null }));
vi.mock("@/lib/observability/client", () => ({ trackEvent: state.noop }));
vi.mock("@/lib/observability/growth", () => ({
  resolveGrowthEntrySurface: () => null,
  resolveGrowthJourneyForPath: () => null,
  trackGrowthFunnelStepCompleted: state.noop,
}));
vi.mock("@/lib/agent/local-onboarding-actions", () => ({
  useLocalOnboardingActionHandler: state.noop,
}));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: state.noop,
}));
vi.mock("@/components/onboarding/OnboardingHeroBackground", () => ({
  OnboardingHeroBackground: () => null,
}));
vi.mock("@/components/app-ui/hushh-loader", () => ({ HushhLoader: () => null }));
vi.mock("@/components/auth/session-verification-recovery", () => ({
  SessionVerificationRecovery: () => null,
}));
vi.mock("@/components/app-ui/native-test-beacon", () => ({
  NativeTestBeacon: () => null,
}));
vi.mock("@/components/onboarding/AuthProviderButton", () => ({
  AuthProviderButton: ({
    label,
    onClick,
    disabled,
  }: {
    label: string;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onClick} disabled={disabled}>
      {label}
    </button>
  ),
}));

import { AuthStep } from "@/components/onboarding/AuthStep";

describe("AuthStep account collision copy and recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.web = true;
    state.google.mockImplementation(() => new Promise(() => {}));
    state.apple.mockImplementation(() => new Promise(() => {}));
    state.microsoft.mockImplementation(() => new Promise(() => {}));
  });

  afterEach(cleanup);

  it("never shows the deleted-account notice beside a new sign-in attempt's outcome", async () => {
    await act(async () => {
      render(<AuthStep redirectPath="/one" notice={<p>Account deleted.</p>} />);
    });
    // Landing here after a deletion starts no sign-in, so it reports none.
    expect(screen.getByText("Account deleted.")).toBeInTheDocument();
    expect(screen.queryByTestId("auth-provider-recovery")).toBeNull();
    expect(state.google).not.toHaveBeenCalled();

    let closeWindow!: (reason: unknown) => void;
    state.google.mockImplementationOnce(() => new Promise((_, reject) => { closeWindow = reject; }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    });
    expect(screen.queryByText("Account deleted.")).toBeNull();

    await act(async () => { closeWindow({ code: "auth/popup-closed-by-user" }); });
    expect(screen.getByTestId("auth-provider-recovery")).toHaveTextContent("Sign-in didn’t finish. Please try again.");
    expect(screen.queryByText("Account deleted.")).toBeNull();
  });

  it("names the existing provider and offers it as the direct recovery action", async () => {
    state.apple.mockRejectedValueOnce({
      code: "auth/account-exists-with-different-credential",
      customData: { _tokenResponse: { verifiedProvider: ["google.com"] } },
    });

    await act(async () => {
      render(<AuthStep redirectPath="/one" />);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue with Apple" }));
    });

    const recovery = screen.getByTestId("auth-provider-recovery");
    expect(recovery).toHaveTextContent(
      "This email already uses Google. Continue with Google.",
    );
    expect(recovery.textContent).not.toContain("this mail");
    expect(state.toastError).toHaveBeenCalledWith(
      "Could not sign in with Apple.",
      {
        description: "This email already uses Google. Continue with Google.",
      },
    );

    expect(
      screen.getByRole("button", { name: "Continue with Google" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Continue with Apple" }),
    ).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Continue with Google" }),
      );
    });
    expect(state.google).toHaveBeenCalledTimes(1);
  });

  it("lets the person return to all sign-in options from provider recovery", async () => {
    state.apple.mockRejectedValueOnce({
      code: "auth/account-exists-with-different-credential",
      existingProvider: "google.com",
    });

    await act(async () => {
      render(<AuthStep redirectPath="/one" />);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue with Apple" }));
    });

    expect(
      screen.queryByRole("button", { name: "Continue with Apple" }),
    ).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Use another sign-in method" }),
      );
    });

    expect(
      screen.getByRole("button", { name: "Continue with Apple" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Continue with Google" }),
    ).toBeInTheDocument();
  });

  it("uses clear email copy without the mail typo when the existing provider is hidden", async () => {
    state.apple.mockRejectedValueOnce({
      code: "auth/account-exists-with-different-credential",
    });

    await act(async () => {
      render(<AuthStep redirectPath="/one" />);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue with Apple" }));
    });

    const expected =
      "This email already uses another sign-in method. Choose the sign-in method you used before to continue.";
    expect(screen.getByTestId("auth-provider-recovery")).toHaveTextContent(
      expected,
    );
    expect(state.toastError).toHaveBeenCalledWith(
      "Could not sign in with Apple.",
      { description: expected },
    );
    expect(
      screen.getByRole("button", { name: "Continue with Google" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Continue with Apple" }),
    ).toBeInTheDocument();
  });

  it("keeps one native sign-in while it finishes, so a second tap cannot replace it", async () => {
    vi.useFakeTimers();
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      state.web = false;
      await act(async () => {
        render(<AuthStep redirectPath="/one" />);
      });
      const google = screen.getByRole("button", { name: "Continue with Google" });
      await act(async () => {
        fireEvent.click(google);
      });
      // Back from the account picker while Firebase is still finishing.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(google).toBeDisabled();
      fireEvent.click(google);
      expect(state.google).toHaveBeenCalledTimes(1);

      // A provider that never answers still leaves a way to try again.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(google).toBeEnabled();
    } finally {
      focus.mockRestore();
      vi.useRealTimers();
    }
  });
});
