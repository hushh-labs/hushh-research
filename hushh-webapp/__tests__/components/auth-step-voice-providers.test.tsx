import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (slots: unknown, context?: { directiveId?: string }) => Promise<unknown>;
type Entry = { id: string; label: string; actionId: string };
type Metadata = { purpose: string; actions: Entry[]; controls: Entry[] };

const state = vi.hoisted(() => ({
  config: { enabled: false, autoReviewerLogin: false },
  web: true,
  handlers: new Map<string, unknown>(),
  metadata: null as unknown,
  microsoft: vi.fn(() => new Promise(() => {})),
  noop: vi.fn(),
  replace: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: state.noop, replace: state.replace }) }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("next/link", () => ({ default: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/lib/testing/native-test", () => ({
  useNativeTestConfig: () => state.config,
  getNativeTestConfig: () => state.config,
}));
vi.mock("@/lib/testing/local-reviewer-auth", () => ({ resolveLocalReviewerCredentials: () => null }));
vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => ({
  user: null, userId: null, loading: false, beginPostAuthSettlement: state.noop, completePostAuthSettlement: state.noop,
}) }));
vi.mock("@/lib/progress/step-progress-context", () => ({ useStepProgress: () => ({ registerSteps: state.noop, completeStep: state.noop, reset: state.noop }) }));
vi.mock("@/lib/services/auth-service", () => ({ AuthService: { signInWithGoogle: vi.fn(), signInWithMicrosoft: state.microsoft, canRequestInitialGoogleContacts: () => false } }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { emailAuthRequest: async () => ({ enabled: false }), getAppReviewModeConfig: async () => ({ enabled: false }) } }));
vi.mock("@/lib/services/legal-acceptance-service", () => ({ LegalAcceptanceService: { recordSignInAcceptance: state.noop } }));
vi.mock("@/lib/services/post-auth-route-service", () => ({ PostAuthRouteService: { resolveAfterLogin: state.noop } }));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({ PreVaultUserStateService: { syncOnboardingJourney: async () => undefined } }));
vi.mock("@/lib/services/onboarding-route-cookie", () => ({ isOnboardingFlowActiveCookieEnabled: () => false, setOnboardingFlowActiveCookie: state.noop, setOnboardingRequiredCookie: state.noop }));
vi.mock("@/lib/capacitor/platform", () => ({ isAndroid: () => false, isWeb: () => state.web }));
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: { error: state.noop } }));
vi.mock("@hushh/morphy/ui", () => ({ Icon: () => null }));
vi.mock("@hushh/morphy/ui/hushh-mark", () => ({ HushhMark: () => null }));
vi.mock("@/lib/observability/client", () => ({ trackEvent: state.noop }));
vi.mock("@/lib/observability/growth", () => ({ resolveGrowthEntrySurface: () => null, resolveGrowthJourneyForPath: () => null, trackGrowthFunnelStepCompleted: state.noop }));
vi.mock("@/lib/agent/local-onboarding-actions", () => ({ useLocalOnboardingActionHandler: (id: string, handler: Handler) => { state.handlers.set(id, handler); } }));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({ usePublishVoiceSurfaceMetadata: (metadata: Metadata) => { state.metadata = metadata; } }));
vi.mock("@/components/onboarding/OnboardingHeroBackground", () => ({ OnboardingHeroBackground: () => null }));
vi.mock("@/components/app-ui/hushh-loader", () => ({ HushhLoader: () => null }));
vi.mock("@/components/auth/session-verification-recovery", () => ({ SessionVerificationRecovery: () => null }));
vi.mock("@/components/app-ui/native-test-beacon", () => ({ NativeTestBeacon: () => null }));
vi.mock("@/components/onboarding/AuthProviderButton", () => ({ AuthProviderButton: ({ label, voiceControlId }: { label: string; voiceControlId?: string }) => (
  <button data-voice-control-id={voiceControlId}>{label}</button>
) }));
import { AuthStep } from "@/components/onboarding/AuthStep";

const PROVIDERS = ["google", "apple", "microsoft"];
const spokenProviders = () => {
  const { actions, controls } = state.metadata as Metadata;
  const names = (entries: Entry[], prefix: string) =>
    PROVIDERS.filter((name) => entries.some((entry) => entry.id === `${prefix}${name}`));
  return { actions: names(actions, "auth.sign_in_"), controls: names(controls, "auth_") };
};

describe("AuthStep voice providers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.handlers.clear();
    state.metadata = null;
    state.web = true;
  });
  afterEach(cleanup);

  it("offers Microsoft to voice wherever its button is shown", async () => {
    await act(async () => { render(<AuthStep redirectPath="/one" />); });
    expect(spokenProviders()).toEqual({ actions: PROVIDERS, controls: PROVIDERS });
    expect((state.metadata as Metadata).purpose).toContain("Apple, Google or Microsoft");
    for (const name of PROVIDERS) {
      expect(document.querySelectorAll(`[data-voice-control-id="auth_${name}"]`)).toHaveLength(1);
    }
    await act(async () => {
      void (state.handlers.get("auth.sign_in_microsoft") as Handler)({}, { directiveId: "d1" });
    });
    expect(state.microsoft).toHaveBeenCalledTimes(1);
  });

  it("does not offer Microsoft in the phone app, which cannot open it", async () => {
    state.web = false;
    await act(async () => { render(<AuthStep redirectPath="/one" />); });
    expect(screen.queryByText("Continue with Microsoft")).toBeNull();
    expect(spokenProviders()).toEqual({
      actions: ["google", "apple"],
      controls: ["google", "apple"],
    });
    expect((state.metadata as Metadata).purpose).not.toContain("Microsoft");
  });
});

describe("AuthStep in the desktop app", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("__HUSHH_DESKTOP__", { account: { cancel: vi.fn() } });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    ["/one/connect", "/one/connect"],
    ["/one/gmail", "/one"],
    ["", "/"],
  ])("goes back from a sign-in for %j to %j", async (redirectPath, parent) => {
    await act(async () => { render(<AuthStep redirectPath={redirectPath} />); });
    fireEvent.click(screen.getByRole("button", { name: /back/i }));
    expect(state.replace).toHaveBeenCalledExactlyOnceWith(parent);
  });
});
