import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStep } from "@/components/onboarding/AuthStep";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

const settlement = vi.hoisted(() => {
  const begin = vi.fn().mockReturnValue(7);
  const complete = vi.fn();
  const admit = vi.fn();
  return {
    currentUser: null as { uid: string } | null,
    pendingUid: null as string | null,
    signIn: vi.fn(), begin, complete, admit,
    emailEnabled: false,
    handlers: new Map<string, () => Promise<{ status: string }>>(),
    contacts: vi.fn().mockResolvedValue(undefined),
    legal: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn().mockResolvedValue(undefined),
    route: vi.fn().mockResolvedValue("/"),
    journey: vi.fn().mockResolvedValue(undefined),
    requiredCookie: vi.fn(), flowCookie: vi.fn(),
    router: { push: vi.fn(), replace: vi.fn() },
    progress: { registerSteps: vi.fn(), completeStep: vi.fn(), reset: vi.fn() },
    mint: vi.fn(), customSignIn: vi.fn(), reviewMode: false, reviewerTrigger: null as null | (() => void),
    native: { enabled: false, autoReviewerLogin: false, expectedUserId: "reviewer", reviewerSessionPassphrase: "mint-only", vaultPassphrase: null },
    auth: { user: null, userId: null as string | null, loading: false, sessionVerificationRequired: false,
      retrySessionVerification: vi.fn(), signOut: vi.fn(),
      beginPostAuthSettlement: begin, admitPostAuthSettlement: admit, completePostAuthSettlement: complete },
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => settlement.router }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => settlement.auth }));
vi.mock("@/lib/services/auth-service", () => ({ AuthService: {
  canRequestInitialGoogleContacts: () => true,
  signInWithGoogle: settlement.signIn,
  getCurrentUser: () => settlement.currentUser,
  signInWithCustomToken: settlement.customSignIn,
} }));
vi.mock("@/lib/services/initial-contacts-onboarding-service", () => ({ InitialContactsOnboardingService: { begin: settlement.contacts } }));
vi.mock("@/lib/services/legal-acceptance-service", () => ({ LegalAcceptanceService: { recordSignInAcceptance: settlement.legal } }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: {
  emailAuthRequest: async () => ({ enabled: settlement.emailEnabled }),
  getAppReviewModeConfig: async () => ({ enabled: settlement.reviewMode }), notifyFirstWelcome: settlement.notify,
  createAppReviewModeSession: settlement.mint,
} }));
vi.mock("@/lib/services/post-auth-route-service", () => ({ PostAuthRouteService: { resolveAfterLogin: settlement.route } }));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({ PreVaultUserStateService: { syncOnboardingJourney: settlement.journey } }));
vi.mock("@/lib/services/onboarding-route-cookie", () => ({
  setOnboardingRequiredCookie: settlement.requiredCookie,
  setOnboardingFlowActiveCookie: settlement.flowCookie,
  isOnboardingFlowActiveCookieEnabled: () => false,
}));
vi.mock("@/lib/auth/google-signup-token", () => ({ preloadGoogleSignupAuth: async () => undefined }));
vi.mock("@/lib/progress/step-progress-context", () => ({ useStepProgress: () => settlement.progress }));
vi.mock("@/lib/capacitor/platform", () => ({ isWeb: () => true, isAndroid: () => false }));
vi.mock("@/lib/testing/native-test", () => ({ getNativeTestConfig: () => settlement.native, useNativeTestConfig: () => settlement.native }));
vi.mock("@/lib/agent/local-onboarding-actions", () => ({ useLocalOnboardingActionHandler: (id: string, handler: () => Promise<{ status: string }>) => {
    settlement.handlers.set(id, handler);
  } }));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({ usePublishVoiceSurfaceMetadata: () => undefined }));
vi.mock("@/lib/observability/client", () => ({ trackEvent: () => undefined }));
vi.mock("@/lib/observability/growth", () => ({ resolveGrowthEntrySurface: () => "login", resolveGrowthJourneyForPath: () => null, trackGrowthFunnelStepCompleted: () => undefined }));
vi.mock("@hushh/morphy/ui", () => ({ Icon: () => null }));
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: { error: vi.fn() } }));
vi.mock("@hushh/morphy/ui/hushh-mark", () => ({ HushhMark: () => null }));
vi.mock("@/components/app-ui/hushh-loader", () => ({ HushhLoader: () => null }));
vi.mock("@/components/auth/session-verification-recovery", () => ({ SessionVerificationRecovery: () => null }));
vi.mock("@/components/onboarding/OnboardingHeroBackground", () => ({ OnboardingHeroBackground: () => null }));
vi.mock("@/components/app-ui/native-test-beacon", () => ({ NativeTestBeacon: (props: {
  attachToBridge: (bridge: { triggerReviewerLogin?: () => void }) => void,
}) => {
  const bridge: { triggerReviewerLogin?: () => void } = {};
  props.attachToBridge(bridge);
  settlement.reviewerTrigger = bridge.triggerReviewerLogin ?? null;
  return null;
} }));
vi.mock("@/components/onboarding/EnterpriseSsoSection", () => ({ EnterpriseSsoSection: () => null }));
vi.mock("@/components/onboarding/AuthProviderButton", () => ({
  AuthProviderButton: (props: { label: string; onClick: () => void; disabled?: boolean }) =>
    createElement("button", { onClick: props.onClick, disabled: props.disabled }, props.label),
}));

describe("AuthStep committed provider settlement", () => {
  beforeEach(() => {
    vi.clearAllMocks(); settlement.currentUser = null;
    settlement.emailEnabled = false;
    settlement.handlers.clear();
    settlement.native.enabled = false; settlement.native.autoReviewerLogin = false;
    settlement.reviewMode = false;
    settlement.auth.user = null;
    settlement.auth.userId = null;
    settlement.pendingUid = null;
    publishValidatedAuthSessionPrincipal(null);
    settlement.begin.mockImplementation((user: { uid: string }) => { settlement.pendingUid = user.uid; return 7; });
    settlement.admit.mockImplementation(async (episode: number) => {
      const uid = settlement.pendingUid;
      if (episode !== 7 || !uid || settlement.currentUser?.uid !== uid) return null;
      publishValidatedAuthSessionPrincipal({ firebaseUid: uid, ownerId: uid, accountGeneration: 0 });
      return uid;
    });
  });
  afterEach(() => { cleanup(); publishValidatedAuthSessionPrincipal(null); });

  it("replaces popup actions, blocks voice confirmation and keeps enabled email sign-in", async () => {
    settlement.emailEnabled = true;
    render(createElement(AuthStep, {
      redirectPath: "/one",
      browserHandoff: createElement("a", { href: "/login" }, "Open in browser"),
    }));
    expect(await screen.findByRole("link", { name: "Open in browser" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Continue with (Apple|Google|Microsoft)/ })).toBeNull();
    expect(screen.queryByText("Find people I know")).toBeNull();
    await expect(settlement.handlers.get("auth.sign_in_google")!()).resolves.toMatchObject({ status: "blocked" });
    expect(settlement.signIn).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Continue with email" }));
    expect(screen.getByLabelText("Email address")).toBeVisible();
    expect(screen.queryByRole("link", { name: "Open in browser" })).toBeNull();
  });

  it("leaves mint-only reviewer authentication to bootstrap, including tap and bridge triggers", async () => {
    settlement.native.enabled = true;
    settlement.native.autoReviewerLogin = true;
    const view = render(createElement(AuthStep, { redirectPath: "/one" }));
    const button = await screen.findByRole("button", { name: "Continue as Reviewer" });
    expect(button).toBeDisabled();
    await act(async () => { fireEvent.click(button); settlement.reviewerTrigger?.(); });
    expect(settlement.mint).not.toHaveBeenCalled();
    expect(settlement.customSignIn).not.toHaveBeenCalled();

    const user = { uid: "reviewer", getIdToken: vi.fn().mockResolvedValue("firebase-token") };
    settlement.currentUser = user;
    Object.assign(settlement.auth, { user, userId: user.uid });
    publishValidatedAuthSessionPrincipal({ firebaseUid: user.uid, ownerId: user.uid, accountGeneration: 0 });
    await act(async () => { view.rerender(createElement(AuthStep, { redirectPath: "/one" })); });
    expect(settlement.route).toHaveBeenCalledTimes(1);
    expect(settlement.router.replace).toHaveBeenCalledExactlyOnceWith("/");
    expect(settlement.mint).not.toHaveBeenCalled();
  });

  it("retains the explicit reviewer bridge action when automatic authentication is disabled", async () => {
    settlement.native.enabled = true;
    settlement.reviewMode = true;
    settlement.mint.mockResolvedValueOnce({ token: "test-custom-token" });
    const user = { uid: "reviewer", getIdToken: vi.fn().mockResolvedValue("firebase-token") };
    settlement.currentUser = user;
    settlement.customSignIn.mockResolvedValueOnce({ user });
    await act(async () => { render(createElement(AuthStep, { redirectPath: "/one" })); });
    await act(async () => { settlement.reviewerTrigger?.(); });
    expect(settlement.mint).toHaveBeenCalledTimes(1);
    expect(settlement.customSignIn).toHaveBeenCalledExactlyOnceWith("test-custom-token");
  });

  it("refuses a captured manual trigger after automatic auth takes ownership before rerender", async () => {
    settlement.reviewMode = true;
    await act(async () => { render(createElement(AuthStep, { redirectPath: "/one" })); });
    const trigger = settlement.reviewerTrigger;
    settlement.native.enabled = true;
    settlement.native.autoReviewerLogin = true;
    await act(async () => { trigger?.(); });
    expect(settlement.mint).not.toHaveBeenCalled();
    expect(settlement.customSignIn).not.toHaveBeenCalled();
  });

  it.each([true, false])("opens Contacts after protected signup only for opt-in (%s)", async (checked) => {
    const user = { uid: "signup", getIdToken: vi.fn().mockResolvedValue("firebase-token") };
    settlement.currentUser = user;
    settlement.signIn.mockResolvedValueOnce({ user, idToken: "firebase-token", isNewUser: true });
    if (checked) settlement.contacts.mockResolvedValueOnce(true);
    settlement.route.mockImplementationOnce(({ redirectPath }) => Promise.resolve(redirectPath));
    render(createElement(AuthStep, { redirectPath: "/" }));
    if (checked) fireEvent.click(await screen.findByRole("checkbox", { name: "Find people I know" }));
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Continue with Google" })); });
    expect(settlement.contacts).toHaveBeenCalledTimes(checked ? 1 : 0);
    expect(settlement.router.replace).toHaveBeenCalledExactlyOnceWith(
      checked ? "/?return_to=%2Fone%2Fwelcome%3Freturn_to%3D%252F" : "/",
    );
  });

  it.each(["unmounted-resolve", "unmounted-reject", "changed-resolve", "changed-reject"])(
    "does not navigate or write route cookies after a pending resolver loses authority (%s)", async (scenario) => {
      let finishRoute!: (value: string) => void;
      let failRoute!: (error: Error) => void;
      settlement.route.mockImplementationOnce(() => new Promise<string>((resolve, reject) => {
        finishRoute = resolve; failRoute = reject;
      }));
      const user = { uid: "current-owner", getIdToken: vi.fn().mockResolvedValue("firebase-token") };
      settlement.currentUser = user;
      settlement.signIn.mockResolvedValueOnce({ user, idToken: "firebase-token", isNewUser: false });
      const view = render(createElement(AuthStep, { redirectPath: "/one" }));
      await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Continue with Google" })); });
      expect(settlement.route).toHaveBeenCalledTimes(1);
      if (scenario.startsWith("unmounted")) view.unmount();
      else settlement.currentUser = { uid: "different-owner" };
      await act(async () => {
        if (scenario.endsWith("reject")) failRoute(new Error("route unavailable"));
        else finishRoute("/");
      });
      expect(settlement.journey).not.toHaveBeenCalled();
      expect(settlement.requiredCookie).not.toHaveBeenCalled();
      expect(settlement.flowCookie).not.toHaveBeenCalled();
      expect(settlement.router.push).not.toHaveBeenCalled();
      expect(settlement.router.replace).not.toHaveBeenCalled();
      expect(settlement.complete).toHaveBeenCalledExactlyOnceWith(7);
    },
  );

  it.each(["same", "opt-in", "changed", "signed-out"] as const)("settles an unmounted signup only for its current Firebase owner (%s)", async (owner) => {
    let finish!: (result: unknown) => void;
    let signal: AbortSignal | undefined;
    let startExchange!: () => void;
    settlement.signIn.mockImplementationOnce((options) => {
      signal = options.signal;
      startExchange = options.onCredentialExchange;
      return new Promise((resolve) => { finish = resolve; });
    });
    const { unmount } = render(createElement(AuthStep, { redirectPath: "/one" }));
    const contacts = await screen.findByRole("checkbox", { name: "Find people I know" });
    expect(contacts).not.toBeChecked();
    if (owner === "opt-in") fireEvent.click(contacts);
    fireEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
    act(() => startExchange());
    const user = { uid: "committed-owner", getIdToken: vi.fn().mockResolvedValue("firebase-token") };
    const result = { user, idToken: "firebase-token", isNewUser: true,
      contactsGrant: { accessToken: "ephemeral-token", authority: "firebase-signup" } };
    unmount();
    expect(signal?.aborted).toBe(true);
    settlement.currentUser = owner === "same" || owner === "opt-in" ? user : owner === "changed" ? { uid: "other-owner" } : null;
    await act(async () => { finish(result); await Promise.resolve(); });
    if (owner === "same" || owner === "opt-in") {
      expect(settlement.begin).toHaveBeenCalledExactlyOnceWith(user);
      expect(settlement.legal).toHaveBeenCalledExactlyOnceWith(user, true);
      if (owner === "opt-in") {
        expect(settlement.contacts).toHaveBeenCalledExactlyOnceWith(result, "google", expect.any(String), true);
      } else {
        expect(settlement.contacts).not.toHaveBeenCalled();
        expect(result.contactsGrant).toBeUndefined();
      }
      expect(settlement.complete).toHaveBeenCalledExactlyOnceWith(7);
    } else {
      expect(settlement.begin).not.toHaveBeenCalled();
      expect(settlement.legal).not.toHaveBeenCalled();
      expect(settlement.contacts).not.toHaveBeenCalled();
    }
    expect(settlement.route).not.toHaveBeenCalled();
    expect(settlement.router.push).not.toHaveBeenCalled();
    expect(settlement.router.replace).not.toHaveBeenCalled();
  });
});

// QA 18 Dec Fx3: a signed-out Files link landed on a generic sign-in with no
// Files wording. The sign-in now names where the link leads.
describe("AuthStep signed-out destination", () => {
  afterEach(() => { cleanup(); });

  it("says the sign-in opens Files when a Files link sent the person here", async () => {
    await act(async () => { render(createElement(AuthStep, { redirectPath: "/one/files?folder=root" })); });
    expect(screen.getByTestId("auth-sign-in-destination")).toHaveTextContent("Sign in to open Files.");
  });

  it("keeps the plain welcome for a sign-in with no named destination", async () => {
    await act(async () => { render(createElement(AuthStep, { redirectPath: "/one" })); });
    expect(screen.queryByTestId("auth-sign-in-destination")).toBeNull();
  });
});

describe("AuthStep layout contract", () => {
  it("uses the shared welcome artwork on sign-in", () => {
    const source = readFileSync(join(process.cwd(), "components/onboarding/AuthStep.tsx"), "utf8");
    const loginPhone = readFileSync(
      join(process.cwd(), "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginPhone.jsx"),
      "utf8",
    );
    const loginDesktop = readFileSync(
      join(process.cwd(), "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginDesktop.jsx"),
      "utf8",
    );
    expect(source).toContain('name="Flow1Login"');
    for (const screenSource of [loginPhone, loginDesktop]) {
      expect(screenSource).toContain("<OneSign />");
      expect(screenSource).toContain("data-auth-content-block");
    }
  });
  it("returns to the canonical onboarding parent instead of browser history", () => {
    const source = readFileSync(
      join(process.cwd(), "components/onboarding/AuthStep.tsx"),
      "utf8",
    );

    expect(source).toContain("buildWelcomeRoute");
    expect(source).toContain("router.replace(");
    expect(source).not.toContain("router.back()");
  });

  it("canonicalizes the post-auth target before every navigation branch", () => {
    const source = readFileSync(
      join(process.cwd(), "components/onboarding/AuthStep.tsx"),
      "utf8",
    );

    expect(source).toContain(
      "const explicitTargetPath = normalizeInternalRouteHref(",
    );
    expect(source).toContain("const targetPath = explicitTargetPath ?? ROUTES.HOME;");
    expect(source).toContain("redirectPath: explicitTargetPath ?? undefined,");
    expect(source).not.toContain("ROUTES.KAI_HOME;");
    expect(source).not.toContain("const fallbackPath = targetPath ||");
    expect(source).not.toContain(
      "lastResolvedNavigationPathRef.current || targetPath ||",
    );
  });

  it("keeps the reviewer fixture out of normal sign-in UI", () => {
    const source = readFileSync(
      join(process.cwd(), "components/onboarding/AuthStep.tsx"),
      "utf8",
    );

    expect(source).toContain(
      "const showReviewer = shouldAutoAuthenticateReviewer(nativeTestConfig) && nativeReviewerVisible;",
    );
    expect(source).not.toContain("isLocalReviewerSurface");
  });

  it("keeps the auth presentation responsive and recovery controls reachable", () => {
    const source = readFileSync(join(process.cwd(), "components/onboarding/AuthStep.tsx"), "utf8");
    const loginPhone = readFileSync(
      join(process.cwd(), "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginPhone.jsx"),
      "utf8",
    );
    const loginDesktop = readFileSync(
      join(process.cwd(), "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginDesktop.jsx"),
      "utf8",
    );
    const phoneCss = readFileSync(
      join(process.cwd(), "components/one-ui/screens/onboarding/Flow1Login/phone.css"),
      "utf8",
    );
    const desktopCss = readFileSync(
      join(process.cwd(), "components/one-ui/screens/onboarding/Flow1Login/desktop.css"),
      "utf8",
    );

    expect(source).toContain("<ScreenFrame");
    expect(source).toContain('name="Flow1Login"');
    expect(source).toContain("overflow-y-auto");
    expect(source).not.toContain('from "./AuthStep.module.css"');
    expect(phoneCss).not.toContain("scale(");
    expect(desktopCss).not.toContain("scale(");
    expect(source).toContain('providerAttempt?.phase === "attention_required"');
    expect(source).toContain("disabled={providerBusy}");
    for (const screenSource of [loginPhone, loginDesktop]) {
      expect(screenSource).toContain("disabled={busy}");
      expect(screenSource).toContain("data-auth-provider-actions");
      expect(screenSource).toContain("data-auth-supporting-content");
    }
  });

  it("keeps the legal footer and links in the auth flow", () => {
    const loginPhone = readFileSync(
      join(process.cwd(), "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginPhone.jsx"),
      "utf8",
    );
    const loginDesktop = readFileSync(
      join(process.cwd(), "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginDesktop.jsx"),
      "utf8",
    );
    for (const screenSource of [loginPhone, loginDesktop]) {
      expect(screenSource).toContain("data-auth-supporting-content");
      expect(screenSource).toContain('data-voice-control-id="auth_terms"');
      expect(screenSource).toContain('data-voice-control-id="auth_privacy"');
    }
  });

  it("links Terms and Privacy to their full pages instead of opening a popup", () => {
    const source = readFileSync(join(process.cwd(), "components/onboarding/AuthStep.tsx"), "utf8");
    const loginPhone = readFileSync(
      join(process.cwd(), "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginPhone.jsx"),
      "utf8",
    );
    const loginDesktop = readFileSync(
      join(process.cwd(), "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginDesktop.jsx"),
      "utf8",
    );

    // Same-tab navigation to the public legal pages: Flow1Login renders plain
    // anchor tags whose hrefs come from AuthStep, while click/voice route in-app.
    expect(source).toContain("termsHref={ROUTES.TERMS}");
    expect(source).toContain("privacyHref={ROUTES.PRIVACY}");
    expect(source).not.toContain('target="_blank"');
    for (const screenSource of [loginPhone, loginDesktop]) {
      expect(screenSource).toMatch(
        /<a className="plain" href=\{termsHref\} data-voice-control-id="auth_terms"/,
      );
      expect(screenSource).toMatch(
        /<a className="plain" href=\{privacyHref\} data-voice-control-id="auth_privacy"/,
      );
      expect(screenSource).not.toContain('target="_blank"');
    }
    // Voice takes the same route as a tap.
    expect(source).toContain("router.push(ROUTES.TERMS)");
    expect(source).toContain("router.push(ROUTES.PRIVACY)");

    // No inline legal document: no dialog, no sheet, no overlay to close.
    expect(source).not.toContain("AuthLegalDialog");
    expect(source).not.toContain("openLegalDoc");
    expect(source).not.toContain("activeLegalDoc");
    expect(source).not.toContain("auth.close_legal");
    expect(source).not.toContain("legal_document");
  });

  it("keeps host-rendered auth slots outside the one-ui style reset", () => {
    const baseCss = readFileSync(
      join(process.cwd(), "components/one-ui/styles-base.css"),
      "utf8",
    );
    expect(baseCss).toContain("[data-one-ui-host-slot]");
    for (const file of [
      "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginPhone.jsx",
      "components/one-ui/screens/onboarding/Flow1Login/Flow1LoginDesktop.jsx",
    ]) {
      const screenSource = readFileSync(join(process.cwd(), file), "utf8");
      for (const slot of ["initialContacts", "browserHandoff", "ssoSlot", "emailSlot", "reviewerSlot"]) {
        expect(screenSource).toContain(`<div data-one-ui-host-slot="">{${slot}}</div>`);
      }
    }
  });
});
