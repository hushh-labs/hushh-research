"use client";

import { canStartReviewerLogin, shouldAutoAuthenticateReviewer } from "@/lib/testing/reviewer-authentication-policy.mjs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Shield } from "@/components/icons";
import { AuthService, type AuthResult } from "@/lib/services/auth-service";
import { EmailSignInSection } from "@/components/onboarding/EmailSignInSection";
import { InitialContactsOnboardingService } from "@/lib/services/initial-contacts-onboarding-service";
import { hasEnterpriseSsoCallbackParams, isEnterpriseSsoEnabled } from "@/lib/auth/enterprise-sso";
import { DesktopSignIn } from "@/components/onboarding/desktop-sign-in";
import { desktopAccount } from "@/lib/desktop/account";
import { localPageOf } from "@/lib/desktop/local-pages";
import { preloadGoogleSignupAuth } from "@/lib/auth/google-signup-token";
import { Checkbox } from "@/components/ui/checkbox";
import { ApiService } from "@/lib/services/api-service";
import { LegalAcceptanceService } from "@/lib/services/legal-acceptance-service";
import { useAuth } from "@/lib/firebase/auth-context";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { SessionVerificationRecovery } from "@/components/auth/session-verification-recovery";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import { useStepProgress } from "@/lib/progress/step-progress-context";
import { isWeb } from "@/lib/capacitor/platform";
import { Icon } from "@hushh/morphy/ui";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { AuthProviderButton } from "@/components/onboarding/AuthProviderButton";
import { EnterpriseSsoSection } from "@/components/onboarding/EnterpriseSsoSection";
import { useLocalOnboardingActionHandler } from "@/lib/agent/local-onboarding-actions";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";
import { PostAuthRouteService } from "@/lib/services/post-auth-route-service";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import {
  isOnboardingFlowActiveCookieEnabled,
  setOnboardingFlowActiveCookie,
  setOnboardingRequiredCookie,
} from "@/lib/services/onboarding-route-cookie";
import {
  buildInitialContactsWelcomeRoute,
  buildOneChatEntry,
  buildWelcomeRoute,
  initialContactsWelcomeDestination,
  isFirebaseSessionOnlyRoute,
  normalizeInternalRouteHref,
  ROUTES,
} from "@/lib/navigation/routes";
import { trackEvent } from "@/lib/observability/client";
import {
  resolveGrowthEntrySurface,
  resolveGrowthJourneyForPath,
  trackGrowthFunnelStepCompleted,
} from "@/lib/observability/growth";
import {
  getNativeTestConfig,
  useNativeTestConfig,
} from "@/lib/testing/native-test";
import { resolveLocalReviewerCredentials } from "@/lib/testing/local-reviewer-auth";
import ScreenFrame from "@/components/one-ui/lib/ScreenFrame";
import * as flow1Login from "@/components/one-ui/screens/onboarding/Flow1Login";

const AUTH_CANCEL_CODES = new Set([
  "auth/popup-closed-by-user",
  "auth/cancelled-popup-request",
  "auth/user-cancelled",
]);

const REVIEWER_BTN_CLASS =
  "!bg-transparent !text-[#5b554d] border border-[#8c6a2b]/40 shadow-none hover:!bg-[#f3eee4]";

type AuthProviderId = "google" | "apple" | "microsoft";
type SignInMethodId = AuthProviderId | "email";
const PROVIDER_NAMES: Readonly<Record<SignInMethodId, string>> = {
  google: "Google",
  apple: "Apple",
  microsoft: "Microsoft",
  email: "Email",
};
const ACCOUNT_COLLISION_FALLBACK_MESSAGE =
  "This email already uses another sign-in method. Choose the sign-in method you used before to continue.";
type ProviderRecovery = {
  message: string;
  actionProvider?: AuthProviderId;
};
// A native sign-in always answers within its own limit (45 seconds on Android),
// so a returning person never needs the quick retry a lost web popup does. A
// retry offered sooner lets a second tap discard the sign-in that is finishing.
const NATIVE_ATTENTION_DELAY_MS = 60_000;

type ProviderAttemptPhase =
  | "launching"
  | "provider_open"
  | "attention_required"
  | "settling";
type ProviderAttempt = {
  id: string;
  provider: AuthProviderId | "email";
  initiator: "tap" | "voice_confirmation";
  directiveId: string | null;
  resumeRoute: string;
  phase: ProviderAttemptPhase;
  startedAt: number;
};

function isAuthCancel(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  return AUTH_CANCEL_CODES.has(code);
}

function debugLog(...args: unknown[]) {
  if (process.env.NODE_ENV !== "production") {
    console.log(...args);
  }
}

function debugError(label: string, error?: unknown) {
  if (process.env.NODE_ENV !== "production" && error !== undefined) {
    console.error(label, error);
    return;
  }
  console.error(label);
}

function normalizeSignInMethod(value: unknown): SignInMethodId | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "google" || normalized === "google.com") return "google";
  if (normalized === "apple" || normalized === "apple.com") return "apple";
  if (normalized === "microsoft" || normalized === "microsoft.com") return "microsoft";
  if (normalized === "email" || normalized === "password" || normalized === "emaillink") {
    return "email";
  }
  return null;
}

function readExistingSignInMethod(
  error: unknown,
  attemptedProvider?: AuthProviderId,
): SignInMethodId | null {
  if (!error || typeof error !== "object") return null;
  const record = error as Record<string, unknown>;
  const customData =
    record.customData && typeof record.customData === "object"
      ? (record.customData as Record<string, unknown>)
      : null;
  const tokenResponse =
    customData?._tokenResponse && typeof customData._tokenResponse === "object"
      ? (customData._tokenResponse as Record<string, unknown>)
      : null;

  const candidates: unknown[] = [];
  if (Array.isArray(tokenResponse?.verifiedProvider)) {
    candidates.push(...tokenResponse.verifiedProvider);
  }
  if (Array.isArray(customData?.verifiedProvider)) {
    candidates.push(...customData.verifiedProvider);
  }
  if (Array.isArray(record.signInMethods)) {
    candidates.push(...record.signInMethods);
  }
  candidates.push(
    record.existingProvider,
    record.existingProviderId,
    customData?.existingProvider,
  );

  for (const candidate of candidates) {
    const method = normalizeSignInMethod(candidate);
    if (method && method !== attemptedProvider) {
      return method;
    }
  }
  return null;
}

function accountCollisionRecovery(
  error: unknown,
  attemptedProvider?: AuthProviderId,
  microsoftOffered = true,
): ProviderRecovery {
  const existingMethod = readExistingSignInMethod(error, attemptedProvider);
  if (!existingMethod) {
    return { message: ACCOUNT_COLLISION_FALLBACK_MESSAGE };
  }
  const providerName = PROVIDER_NAMES[existingMethod];
  const message = `This email already uses ${providerName}. Continue with ${providerName}.`;
  if (
    existingMethod === "google" ||
    existingMethod === "apple" ||
    (existingMethod === "microsoft" && microsoftOffered)
  ) {
    return { message, actionProvider: existingMethod };
  }
  return { message };
}

function authErrorMessage(error: unknown, attemptedProvider?: AuthProviderId): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    if (code === "auth/account-exists-with-different-credential") {
      return accountCollisionRecovery(error, attemptedProvider).message;
    }
    if (code === "auth/network-request-failed") {
      return "Network error. Check your connection and try again.";
    }
    if (code === "auth/popup-blocked") {
      return "Your browser blocked the sign-in popup. Allow popups for this site and try again.";
    }
  }
  return error instanceof Error && error.message
    ? error.message
    : "Sign-in failed. Please try again.";
}

/** Workspace names a signed-out link may open, keyed by route path. */
const SIGN_IN_DESTINATION_LABELS: Readonly<Record<string, string>> = {
  [ROUTES.ONE_FILES]: "Files",
};

function signInDestinationLabel(redirectPath: string): string | null {
  const path = redirectPath.split(/[?#]/, 1)[0] ?? "";
  return SIGN_IN_DESTINATION_LABELS[path] ?? null;
}

export function AuthStep({
  redirectPath,
  browserHandoff,
  notice,
}: {
  browserHandoff?: React.ReactElement | null;
  /** One landing message, inside this screen's own white surface. */
  notice?: React.ReactNode;
  redirectPath: string;
  compact?: boolean;
}) {
  const [hydrated, setHydrated] = useState(false);
  const desktop = desktopAccount();
  const inBrowser = Boolean(desktop || browserHandoff);
  const [findInitialContacts, setFindInitialContacts] = useState(false);
  const initialContactsEnabled = !inBrowser && AuthService.canRequestInitialGoogleContacts();
  const nativeTestConfig = useNativeTestConfig();
  const router = useRouter();
  const {
    user,
    userId,
    loading: authLoading,
    sessionVerificationRequired,
    retrySessionVerification,
    signOut,
    beginPostAuthSettlement,
    admitPostAuthSettlement,
    completePostAuthSettlement,
  } = useAuth();
  const { registerSteps, completeStep, reset } = useStepProgress();
  const lastNavigationKeyRef = useRef<string | null>(null);
  const lastResolvedNavigationPathRef = useRef<string | null>(null);
  const autoReviewerLoginStartedRef = useRef(false);
  const [nativeReviewerVisible, setNativeReviewerVisible] = useState(
    nativeTestConfig.autoReviewerLogin,
  );
  const [nativeAuthState, setNativeAuthState] = useState<
    "anonymous" | "pending" | "authenticated"
  >(nativeTestConfig.autoReviewerLogin ? "pending" : "anonymous");
  const [nativeDataState, setNativeDataState] = useState<
    "loading" | "loaded" | "error"
  >(nativeTestConfig.autoReviewerLogin ? "loading" : "loaded");
  const [nativeErrorCode, setNativeErrorCode] = useState<string | null>(null);
  const providerAttemptRef = useRef<ProviderAttempt | null>(null);
  const emailBusyRef = useRef(false);
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailExpanded, setEmailExpanded] = useState(false);
  // A landing notice describes the previous session. The first sign-in attempt
  // retires it, so it never sits beside that attempt's own outcome.
  const [signInStarted, setSignInStarted] = useState(false);
  const handleEmailExpanded = useCallback((expanded: boolean) => {
    setEmailExpanded(expanded);
    if (expanded) setSignInStarted(true);
  }, []);
  const setEmailOperationBusy = useCallback((busy: boolean) => {
    emailBusyRef.current = busy;
    setEmailBusy(busy);
  }, []);
  const providerAttemptSequenceRef = useRef(0);
  const providerAbortRef = useRef<AbortController | null>(null);
  const attentionResolversRef = useRef(
    new Map<string, (result: { status: "started"; summary: string }) => void>(),
  );
  const [providerAttempt, setProviderAttempt] =
    useState<ProviderAttempt | null>(null);
  const [providerRecovery, setProviderRecovery] = useState<ProviderRecovery | null>(null);
  const providerBusy = Boolean(
    emailBusy || (providerAttempt && providerAttempt.phase !== "attention_required"),
  );

  const [reviewModeConfig, setReviewModeConfig] = useState<{
    enabled: boolean;
  }>({ enabled: false });
  const shouldUseNativeTestBootstrap = nativeTestConfig.enabled && nativeTestConfig.autoReviewerLogin;
  const preserveOnboardingAuditRoute =
    nativeTestConfig.enabled &&
    nativeTestConfig.expectedRoute === ROUTES.ONE_SETUP_FINANCE &&
    redirectPath === ROUTES.ONE_SETUP_FINANCE;
  // A signed-out link into a private workspace says where it leads, so the
  // person knows this sign-in opens Files rather than a generic One screen.
  const signInDestination = signInDestinationLabel(redirectPath);
  const growthJourney = useMemo(
    () => resolveGrowthJourneyForPath(redirectPath),
    [redirectPath],
  );
  const growthEntrySurface = useMemo(
    () => resolveGrowthEntrySurface(redirectPath),
    [redirectPath],
  );

  useEffect(() => {
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (isWeb() && !inBrowser) {
      void preloadGoogleSignupAuth().catch(() => undefined);
    }
  }, [inBrowser]);

  useEffect(() => () => providerAbortRef.current?.abort(), []);

  const publishProviderAttempt = useCallback(
    (attempt: ProviderAttempt | null) => {
      providerAttemptRef.current = attempt;
      setProviderAttempt(attempt);
      if (attempt) setSignInStarted(true);
    },
    [],
  );

  const updateProviderAttemptPhase = useCallback(
    (attemptId: string, phase: ProviderAttemptPhase) => {
      const current = providerAttemptRef.current;
      if (!current || current.id !== attemptId) return false;
      publishProviderAttempt({ ...current, phase });
      return true;
    },
    [publishProviderAttempt],
  );

  useEffect(() => {
    let attentionTimer: number | null = null;
    const attentionDelayMs = isWeb() ? 750 : NATIVE_ATTENTION_DELAY_MS;
    const scheduleAttentionRecovery = () => {
      const current = providerAttemptRef.current;
      if (
        !current || current.provider === "email" ||
        (current.phase !== "launching" && current.phase !== "provider_open") ||
        Date.now() - current.startedAt < 250
      ) {
        return;
      }
      if (attentionTimer !== null) return;
      attentionTimer = window.setTimeout(() => {
        attentionTimer = null;
        const active = providerAttemptRef.current;
        if (
          !active ||
          active.id !== current.id ||
          (active.phase !== "launching" && active.phase !== "provider_open") ||
          user
        ) {
          return;
        }
        updateProviderAttemptPhase(active.id, "attention_required");
        attentionResolversRef.current.get(active.id)?.({
          status: "started",
          summary: `${PROVIDER_NAMES[active.provider]} sign-in still needs attention. You can retry securely.`,
        });
        attentionResolversRef.current.delete(active.id);
      }, attentionDelayMs);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") scheduleAttentionRecovery();
    };
    window.addEventListener("focus", scheduleAttentionRecovery);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    const focusPoll = window.setInterval(() => {
      if (document.hasFocus()) scheduleAttentionRecovery();
    }, 250);
    return () => {
      if (attentionTimer !== null) window.clearTimeout(attentionTimer);
      window.clearInterval(focusPoll);
      window.removeEventListener("focus", scheduleAttentionRecovery);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [updateProviderAttemptPhase, user]);

  const returnToWelcome = useCallback(async () => {
    if (providerBusy) {
      return {
        status: "blocked" as const,
        summary: "Sign-in is still in progress.",
      };
    }
    router.replace(
      buildWelcomeRoute(redirectPath === ROUTES.HOME ? null : redirectPath),
    );
    return {
      status: "started" as const,
      summary: "Returning to One's welcome screen.",
      routeAfter: buildWelcomeRoute(
        redirectPath === ROUTES.HOME ? null : redirectPath,
      ),
      screenAfter: "one_intro",
    };
  }, [providerBusy, redirectPath, router]);

  const handleBack = useCallback(() => {
    // The desktop app has pages without an account. An agent's own page has none: its parent is the Dashboard.
    if (desktop && redirectPath && !providerBusy)
      router.replace(localPageOf(redirectPath.split("?")[0]!) ? redirectPath : ROUTES.ONE_HOME);
    else void returnToWelcome();
  }, [desktop, providerBusy, redirectPath, returnToWelcome, router]);

  const resolveAndNavigate = useCallback(
    async (
      userId: string,
      idToken?: string,
      phoneNumber?: string | null,
      resumeTarget?: string,
      canContinue: () => boolean = () => true,
    ) => {
      if (!canContinue()) return undefined;
      const explicitTargetPath = normalizeInternalRouteHref(
        resumeTarget || redirectPath,
      );
      const targetPath = explicitTargetPath ?? ROUTES.HOME;
      const navigationKey = `${userId}:${targetPath}`;
      if (lastNavigationKeyRef.current === navigationKey) {
        return lastResolvedNavigationPathRef.current || targetPath;
      }
      lastNavigationKeyRef.current = navigationKey;
      const stillCurrent = () => {
        if (canContinue()) return true;
        if (lastNavigationKeyRef.current === navigationKey) lastNavigationKeyRef.current = null;
        return false;
      };

      try {
        if (preserveOnboardingAuditRoute) {
          setOnboardingRequiredCookie(false);
          setOnboardingFlowActiveCookie(false);
          router.push(ROUTES.ONE_SETUP_FINANCE);
          lastResolvedNavigationPathRef.current = ROUTES.ONE_SETUP_FINANCE;
          return ROUTES.ONE_SETUP_FINANCE;
        }
        const resolvedIdToken =
          idToken ||
          (user ? await user.getIdToken().catch(() => undefined) : undefined);
        if (!stillCurrent()) return undefined;
        const resolvedPath = await PostAuthRouteService.resolveAfterLogin({
          userId,
          redirectPath: explicitTargetPath ?? undefined,
          idToken: resolvedIdToken,
          phoneNumber,
        });
        if (!stillCurrent()) return undefined;

        const resumeImportFlow =
          resolvedPath === ROUTES.KAI_HOME &&
          isOnboardingFlowActiveCookieEnabled();
        const nextPath = resumeImportFlow ? ROUTES.KAI_IMPORT : resolvedPath;

        const firebaseSessionOnly = isFirebaseSessionOnlyRoute(nextPath);
        if (!firebaseSessionOnly && nextPath !== ROUTES.HOME && !nextPath.startsWith("/?")) {
          await PreVaultUserStateService.syncOnboardingJourney({
            userId,
            phase:
              nextPath === ROUTES.PHONE_MANDATE
                ? "phone_required"
                : "setup_hub",
            callbackState: "succeeded",
            idToken: resolvedIdToken,
          }).catch((journeyError) => {
            console.warn(
              "[AuthStep] Failed to persist onboarding journey:",
              journeyError,
            );
          });
        }
        if (!stillCurrent()) return undefined;
        setOnboardingRequiredCookie(
          !firebaseSessionOnly && nextPath === ROUTES.ONE_SETUP,
        );
        setOnboardingFlowActiveCookie(
          !firebaseSessionOnly && nextPath === ROUTES.KAI_IMPORT,
        );
        router.replace(nextPath);
        lastResolvedNavigationPathRef.current = nextPath;
        return nextPath;
      } catch (error) {
        if (!stillCurrent()) return undefined;
        console.warn("[AuthStep] Failed to resolve post-auth route:", error);
        const safeFallbackPath =
          targetPath === ROUTES.ONE_SETUP ? ROUTES.HOME :
          targetPath === ROUTES.ONE_SETUP_FINANCE ||
          targetPath === ROUTES.KAI_IMPORT
            ? ROUTES.KAI_HOME
            : targetPath;
        setOnboardingRequiredCookie(safeFallbackPath === ROUTES.ONE_SETUP);
        setOnboardingFlowActiveCookie(safeFallbackPath === ROUTES.KAI_IMPORT);
        router.replace(safeFallbackPath);
        lastResolvedNavigationPathRef.current = safeFallbackPath;
        return safeFallbackPath;
      }
    },
    [preserveOnboardingAuditRoute, redirectPath, router, user],
  );

  useEffect(() => {
    registerSteps(1);
    return () => reset();
  }, [registerSteps, reset]);

  useEffect(() => {
    if (!growthJourney || authLoading || user) return;
    trackGrowthFunnelStepCompleted({
      journey: growthJourney,
      step: "entered",
      entrySurface: growthEntrySurface,
      dedupeKey: `growth:${growthJourney}:entered:${growthEntrySurface}`,
      dedupeWindowMs: 5_000,
    });
  }, [authLoading, growthEntrySurface, growthJourney, user]);

  useEffect(() => {
    if (authLoading || sessionVerificationRequired) return;
    completeStep();
    if (user && userId && !providerAttemptRef.current) {
      if (growthJourney) {
        trackGrowthFunnelStepCompleted({
          journey: growthJourney,
          step: "auth_completed",
          entrySurface: growthEntrySurface,
          authMethod: "existing_session",
          dedupeKey: `growth:${growthJourney}:auth_completed:existing_session`,
          dedupeWindowMs: 5_000,
        });
      }
      debugLog("[AuthStep] User authenticated, navigating to:", redirectPath);
      const owner = snapshotValidatedAuthSessionOwner();
      if (!owner || owner.userId !== userId) return;
      void resolveAndNavigate(userId, undefined, user.phoneNumber, undefined,
        () => isValidatedAuthSessionOwnerCurrent(owner));
    }
  }, [
    redirectPath,
    user,
    userId,
    authLoading,
    sessionVerificationRequired,
    completeStep,
    growthEntrySurface,
    growthJourney,
    providerAttempt?.id,
    resolveAndNavigate,
  ]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const config = await ApiService.getAppReviewModeConfig();
      if (!cancelled) setReviewModeConfig(config);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleReviewerLogin = useCallback(async (interactive: boolean) => {
    const liveConfig = getNativeTestConfig();
    if (shouldUseNativeTestBootstrap || (liveConfig.enabled && liveConfig.autoReviewerLogin)) return;
    if (interactive) setSignInStarted(true);
    trackEvent("auth_started", {
      action: "reviewer",
    });
    try {
      const localReviewerCredentials = resolveLocalReviewerCredentials(
        typeof window !== "undefined" ? window.location.hostname : null,
      );

      if (!canStartReviewerLogin(getNativeTestConfig(), reviewModeConfig.enabled, Boolean(localReviewerCredentials))) {
        throw new Error("Reviewer mode is not enabled");
      }

      const authResult = localReviewerCredentials
        ? await AuthService.signInWithEmailAndPassword(
            localReviewerCredentials.email,
            localReviewerCredentials.password,
          )
        : await (async () => {
            const { token } = await ApiService.createAppReviewModeSession(
              "reviewer",
              {
                reviewerUid: nativeTestConfig.autoReviewerLogin
                  ? nativeTestConfig.expectedUserId
                  : null,
                // The backend mint requires the reviewer passphrase; only
                // native test mode holds it. See app-review-mode-config.md.
                smokePassphrase: nativeTestConfig.autoReviewerLogin
                  ? nativeTestConfig.reviewerSessionPassphrase ||
                    nativeTestConfig.vaultPassphrase
                  : null,
              },
            );
            return AuthService.signInWithCustomToken(token);
          })();
      const authenticatedUser = authResult.user;

      if (authenticatedUser) {
        setNativeAuthState("authenticated");
        setNativeDataState("loaded");
        setNativeErrorCode(null);
        void LegalAcceptanceService.recordSignInAcceptance(
          authenticatedUser,
          interactive,
        );
        trackEvent("auth_succeeded", {
          action: "reviewer",
          result: "success",
        });
        if (growthJourney) {
          trackGrowthFunnelStepCompleted({
            journey: growthJourney,
            step: "auth_completed",
            entrySurface: growthEntrySurface,
            authMethod: "reviewer",
            dedupeKey: `growth:${growthJourney}:auth_completed:reviewer`,
            dedupeWindowMs: 5_000,
          });
        }
        const settlementId = beginPostAuthSettlement(authenticatedUser);
        try {
          const ownerId = await admitPostAuthSettlement(settlementId);
          if (!ownerId) return;
          const owner = snapshotValidatedAuthSessionOwner();
          if (!owner || owner.userId !== ownerId) return;
          await resolveAndNavigate(
            ownerId,
            await authenticatedUser.getIdToken(),
            authenticatedUser.phoneNumber,
            undefined,
            () => isValidatedAuthSessionOwnerCurrent(owner),
          );
        } finally {
          completePostAuthSettlement(settlementId);
        }
      } else {
        trackEvent("auth_failed", {
          action: "reviewer",
          result: "error",
          error_class: "missing_user",
        });
        morphyToast.error("Reviewer login failed: no user session returned.");
      }
    } catch (err: unknown) {
      setNativeAuthState("anonymous");
      setNativeDataState("error");
      setNativeErrorCode("reviewer_login_failed");
      debugError("[AuthStep] Reviewer login failed", err);
      trackEvent("auth_failed", {
        action: "reviewer",
        result: "error",
        error_class: "auth_failed",
      });
      morphyToast.error(
        err instanceof Error ? err.message : "Failed to sign in as reviewer",
      );
    }
  }, [
    beginPostAuthSettlement,
    admitPostAuthSettlement,
    completePostAuthSettlement,
    growthEntrySurface,
    growthJourney,
    nativeTestConfig.autoReviewerLogin,
    nativeTestConfig.expectedUserId,
    nativeTestConfig.reviewerSessionPassphrase,
    nativeTestConfig.vaultPassphrase,
    resolveAndNavigate,
    reviewModeConfig.enabled,
    shouldUseNativeTestBootstrap,
  ]);

  useEffect(() => {
    if (shouldUseNativeTestBootstrap) {
      return;
    }
    if (authLoading || user || autoReviewerLoginStartedRef.current) {
      return;
    }

    let attempts = 0;
    const tryAutoReviewerLogin = () => {
      const liveConfig = getNativeTestConfig();
      const requested = shouldAutoAuthenticateReviewer(liveConfig);
      setNativeReviewerVisible(requested);
      if (!requested) {
        attempts += 1;
        return attempts >= 40;
      }

      autoReviewerLoginStartedRef.current = true;
      setNativeAuthState("pending");
      setNativeDataState("loading");
      setNativeErrorCode(null);
      void handleReviewerLogin(false);
      return true;
    };

    if (tryAutoReviewerLogin()) {
      return;
    }

    const timer = window.setInterval(() => {
      if (tryAutoReviewerLogin()) {
        window.clearInterval(timer);
      }
    }, 250);

    return () => {
      window.clearInterval(timer);
    };
  }, [
    authLoading,
    handleReviewerLogin,
    reviewModeConfig.enabled,
    shouldUseNativeTestBootstrap,
    user,
  ]);

  const finishAuthentication = useCallback(async (
    result: AuthResult, method: AuthProviderId | "email", resumeRoute: string, attemptId: string, signal?: AbortSignal,
  ) => {
    const ownsAttempt = () => providerAttemptRef.current?.id === attemptId
      && (!isWeb() || AuthService.getCurrentUser()?.uid === result.user.uid);
    if (!ownsAttempt()) throw new Error("The active sign-in session changed.");
    const settlementId = beginPostAuthSettlement(result.user);
    try {
      const ownerId = await admitPostAuthSettlement(settlementId);
      if (!ownerId || !ownsAttempt()) return undefined;
      const owner = snapshotValidatedAuthSessionOwner();
      if (!owner || owner.userId !== ownerId) return undefined;
      const canContinue = () => ownsAttempt() && isValidatedAuthSessionOwnerCurrent(owner);
      const idToken = result.idToken || await result.user.getIdToken();
      if (!canContinue()) throw new Error("The active sign-in session changed.");
      void Promise.race([
        import("@/lib/observability/identity").then(({ setObservabilityUserId }) =>
          setObservabilityUserId(ownerId)
        ),
        new Promise((resolve) => setTimeout(resolve, 150)),
      ])
        .catch(() => undefined)
        .finally(() => {
          trackEvent("auth_succeeded", { action: method, result: "success" });
        });
      void ApiService.notifyFirstWelcome({ idToken });
      void LegalAcceptanceService.recordSignInAcceptance(result.user, true);
      let destination = resumeRoute;
      if (method === "google" && initialContactsEnabled && findInitialContacts) {
        const enrolled = await InitialContactsOnboardingService.begin(result, method, attemptId, true).catch(() => false);
        // Carry explicit consent through phone and vault entry. Never replace
        // a provider callback or setup child with a fallback to home.
        if (enrolled && initialContactsWelcomeDestination(resumeRoute) === resumeRoute) {
          destination = buildOneChatEntry(buildInitialContactsWelcomeRoute(resumeRoute));
        }
      } else {
        delete result.contactsGrant;
      }
      if (growthJourney) {
        trackGrowthFunnelStepCompleted({ journey: growthJourney, step: "auth_completed",
          entrySurface: growthEntrySurface, authMethod: method,
          dedupeKey: `growth:${growthJourney}:auth_completed:${method}`, dedupeWindowMs: 5_000 });
      }
      if (signal?.aborted) return undefined;
      return await resolveAndNavigate(ownerId, idToken, result.user.phoneNumber, destination,
        () => !signal?.aborted && canContinue());
    } finally { completePostAuthSettlement(settlementId); }
  }, [beginPostAuthSettlement, admitPostAuthSettlement, completePostAuthSettlement, initialContactsEnabled, findInitialContacts, growthEntrySurface, growthJourney, resolveAndNavigate]);

  const handleEmailAuthenticated = useCallback(async (customToken: string) => {
    if (providerAttemptRef.current) throw new Error("Another sign-in is in progress.");
    const attempt: ProviderAttempt = {
      id: `email_${Date.now()}_${++providerAttemptSequenceRef.current}`, provider: "email",
      initiator: "tap", directiveId: null, resumeRoute: redirectPath, phase: "settling", startedAt: Date.now(),
    };
    const controller = new AbortController();
    providerAbortRef.current?.abort();
    providerAbortRef.current = controller;
    publishProviderAttempt(attempt);
    try {
      const result = await AuthService.signInWithCustomToken(customToken);
      if ((providerAttemptRef.current as ProviderAttempt | null)?.id !== attempt.id) throw new Error("Restart sign-in.");
      await finishAuthentication(result, "email", attempt.resumeRoute, attempt.id, controller.signal);
    } finally {
      if (providerAbortRef.current === controller) providerAbortRef.current = null;
      if ((providerAttemptRef.current as ProviderAttempt | null)?.id === attempt.id) publishProviderAttempt(null);
    }
  }, [finishAuthentication, publishProviderAttempt, redirectPath]);

  const handleProviderLogin = useCallback(
    (
      provider: AuthProviderId,
      context: {
        initiator: "tap" | "voice_confirmation";
        directiveId?: string | null;
      },
    ) => {
      if (inBrowser) {
        return Promise.resolve({
          status: "blocked" as const,
          summary: "Open this page in your browser to use that sign-in option.",
        });
      }
      const active = providerAttemptRef.current;
      if (emailExpanded || emailBusyRef.current || (active && active.phase !== "attention_required")) {
        return Promise.resolve({
          status: "blocked" as const,
          summary: "A sign-in window is already open.",
        });
      }

      providerAttemptSequenceRef.current += 1;
      providerAbortRef.current?.abort();
      const controller = new AbortController();
      providerAbortRef.current = controller;
      setProviderRecovery(null);
      const attempt: ProviderAttempt = {
        id: `provider_${Date.now().toString(36)}_${providerAttemptSequenceRef.current}`,
        provider,
        initiator: context.initiator,
        directiveId: context.directiveId ?? null,
        resumeRoute: redirectPath,
        phase: "launching",
        startedAt: Date.now(),
      };
      publishProviderAttempt(attempt);
      trackEvent("auth_started", { action: provider });

      const providerPromise =
        provider === "google"
          ? AuthService.signInWithGoogle({
              purpose: initialContactsEnabled && findInitialContacts ? "initial_contacts" : "authentication",
              includeContacts: initialContactsEnabled && findInitialContacts,
              signal: controller.signal,
              onCredentialExchange: () => updateProviderAttemptPhase(attempt.id, "settling"),
            })
          : provider === "apple" ? AuthService.signInWithApple() : AuthService.signInWithMicrosoft();
      updateProviderAttemptPhase(attempt.id, "provider_open");

      const attentionPromise = new Promise<{
        status: "started";
        summary: string;
      }>((resolve) => {
        attentionResolversRef.current.set(attempt.id, resolve);
      });

      const settlementPromise = providerPromise
        .then(async (authResult) => {
          if (providerAttemptRef.current?.id !== attempt.id) {
            return {
              status: "blocked" as const,
              summary: "A newer sign-in attempt replaced this one.",
            };
          }
          if (!controller.signal.aborted) updateProviderAttemptPhase(attempt.id, "settling");
          const authenticatedUser = authResult.user;
          if (!authenticatedUser) {
            trackEvent("auth_failed", {
              action: provider,
              result: "error",
              error_class: "missing_user",
            });
            morphyToast.error(
              "Sign-in completed but no user session was returned.",
              { description: "Please try again." },
            );
            return {
              status: "failed" as const,
              summary: `${PROVIDER_NAMES[provider]} did not return a user session.`,
            };
          }
            const routeAfter = await finishAuthentication(authResult, provider, attempt.resumeRoute, attempt.id, controller.signal);
            return {
              status: "succeeded" as const,
              summary: `${PROVIDER_NAMES[provider]} sign-in completed.`,
              routeAfter,
            };
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || providerAttemptRef.current?.id !== attempt.id) {
            return {
              status: "blocked" as const,
              summary: "A newer sign-in attempt replaced this one.",
            };
          }
          const cancelled = isAuthCancel(error);
          const errorCode =
            error && typeof error === "object" && "code" in error
              ? String((error as { code?: unknown }).code ?? "")
              : "";
          if (errorCode === "auth/popup-closed-by-user") {
            setProviderRecovery({ message: "Sign-in didn’t finish. Please try again." });
          } else if (errorCode === "auth/account-exists-with-different-credential") {
            setProviderRecovery(accountCollisionRecovery(error, provider, isWeb()));
          }
          if (!cancelled) {
            debugError(`[AuthStep] ${provider} login failed`, error);
          }
          trackEvent("auth_failed", {
            action: provider,
            result: "error",
            error_class: errorCode || "auth_failed",
          });
          const message = authErrorMessage(error, provider);
          if (!cancelled) {
            morphyToast.error(
              `Could not sign in with ${PROVIDER_NAMES[provider]}.`,
              { description: message },
            );
          }
          return {
            status: cancelled ? ("blocked" as const) : ("failed" as const),
            summary: cancelled
              ? `${PROVIDER_NAMES[provider]} sign-in was cancelled.`
              : message,
          };
        })
        .finally(() => {
          if (providerAbortRef.current === controller) providerAbortRef.current = null;
          attentionResolversRef.current.delete(attempt.id);
          if (providerAttemptRef.current?.id === attempt.id) {
            publishProviderAttempt(null);
          }
        });

      return Promise.race([settlementPromise, attentionPromise]);
    },
    [
      initialContactsEnabled,
      findInitialContacts,
      inBrowser,
      emailExpanded,
      finishAuthentication,
      publishProviderAttempt,
      redirectPath,
      updateProviderAttemptPhase,
    ],
  );

  useLocalOnboardingActionHandler("auth.sign_in_google", (_slots, context) =>
    handleProviderLogin("google", {
      initiator: "voice_confirmation",
      directiveId: context?.directiveId ?? null,
    }),
  );
  useLocalOnboardingActionHandler("auth.sign_in_apple", (_slots, context) =>
    handleProviderLogin("apple", {
      initiator: "voice_confirmation",
      directiveId: context?.directiveId ?? null,
    }),
  );
  useLocalOnboardingActionHandler("auth.sign_in_microsoft", (_slots, context) =>
    handleProviderLogin("microsoft", {
      initiator: "voice_confirmation",
      directiveId: context?.directiveId ?? null,
    }),
  );
  useLocalOnboardingActionHandler("onboarding.back_to_intro", returnToWelcome);
  // Terms and Privacy Policy are ordinary pages. Voice takes the same
  // same-tab navigation the footer links do; Back returns to sign-in.
  useLocalOnboardingActionHandler("auth.open_terms", async () => {
    router.push(ROUTES.TERMS);
    return {
      status: "started",
      summary: "Opening the Terms.",
      routeAfter: ROUTES.TERMS,
    };
  });
  useLocalOnboardingActionHandler("auth.open_privacy", async () => {
    router.push(ROUTES.PRIVACY);
    return {
      status: "started",
      summary: "Opening the Privacy Policy.",
      routeAfter: ROUTES.PRIVACY,
    };
  });

  // Microsoft sign-in has no native bridge, so phones neither show nor offer it.
  const microsoftOffered = isWeb();
  usePublishVoiceSurfaceMetadata(
    {
      screenId: "login",
      title: "Sign in to One",
      purpose:
        `This is the sign-in screen. Help the person sign in with ${microsoftOffered ? "Apple, Google or Microsoft" : "Apple or Google"} so they can open their private vault. Terms and Privacy Policy open as their own pages.`,
      actions: [
        ...(!inBrowser && !providerBusy && !emailExpanded
          ? [
              {
                id: "auth.sign_in_google",
                actionId: "auth.sign_in_google",
                label: "Continue with Google",
                purpose: "Open the Google sign-in popup.",
              },
              {
                id: "auth.sign_in_apple",
                actionId: "auth.sign_in_apple",
                label: "Continue with Apple",
                purpose: "Open the Apple sign-in popup.",
              },
              ...(microsoftOffered
                ? [
                    {
                      id: "auth.sign_in_microsoft",
                      actionId: "auth.sign_in_microsoft",
                      label: "Continue with Microsoft",
                      purpose: "Open the Microsoft sign-in popup.",
                    },
                  ]
                : []),
            ]
          : []),
        {
          id: "auth.open_terms",
          actionId: "auth.open_terms",
          label: "Terms",
          purpose: "Open the Terms page.",
        },
        {
          id: "auth.open_privacy",
          actionId: "auth.open_privacy",
          label: "Privacy Policy",
          purpose: "Open the Privacy Policy page.",
        },
        ...(!providerBusy && !emailExpanded
          ? [
              {
                id: "onboarding.back_to_intro",
                actionId: "onboarding.back_to_intro",
                label: "Back to welcome",
                purpose:
                  "Return to One's public welcome screen while preserving a valid pending destination.",
              },
            ]
          : []),
      ],
      controls: [
        ...(!inBrowser && !providerBusy && !emailExpanded
          ? [
              {
                id: "auth_google",
                label: "Continue with Google",
                purpose: "Open the Google sign-in popup.",
                actionId: "auth.sign_in_google",
                role: "button",
              },
              {
                id: "auth_apple",
                label: "Continue with Apple",
                purpose: "Open the Apple sign-in popup.",
                actionId: "auth.sign_in_apple",
                role: "button",
              },
              ...(microsoftOffered
                ? [
                    {
                      id: "auth_microsoft",
                      label: "Continue with Microsoft",
                      purpose: "Open the Microsoft sign-in popup.",
                      actionId: "auth.sign_in_microsoft",
                      role: "button",
                    },
                  ]
                : []),
            ]
          : []),
        {
          id: "auth_terms",
          label: "Terms",
          purpose: "Open the Terms page.",
          actionId: "auth.open_terms",
          role: "link",
        },
        {
          id: "auth_privacy",
          label: "Privacy Policy",
          purpose: "Open the Privacy Policy page.",
          actionId: "auth.open_privacy",
          role: "link",
        },
        ...(!providerBusy && !emailExpanded
          ? [
              {
                id: "auth_back",
                label: "Back to welcome",
                purpose:
                  "Return to One's public welcome screen while preserving a valid pending destination.",
                actionId: "onboarding.back_to_intro",
                role: "button" as const,
              },
            ]
          : []),
      ],
      modalState: null,
      activeControlId: null,
    },
    { role: "route", routeKey: ROUTES.LOGIN },
  );

  if (hydrated && !authLoading && sessionVerificationRequired) {
    return (
      <SessionVerificationRecovery
        onRetry={retrySessionVerification}
        onSignOut={() => void signOut({ skipFcmCleanup: true })}
      />
    );
  }

  if (!hydrated || authLoading || user) {
    return (
      <HushhLoader
        stage={!hydrated || authLoading ? "session" : "workspace"}
        label="Checking session"
        holdThroughNavigation={hydrated && !authLoading && Boolean(user)}
      />
    );
  }

  // An existing SSO return still owns its single-use callback and URL cleanup.
  const showSso =
    isEnterpriseSsoEnabled() &&
    isWeb() &&
    (!inBrowser || hasEnterpriseSsoCallbackParams(new URLSearchParams(window.location.search)));
  const showReviewer = shouldAutoAuthenticateReviewer(nativeTestConfig) && nativeReviewerVisible;
  const recoveryProvider =
    !inBrowser &&
    !providerAttempt &&
    providerRecovery?.actionProvider &&
    (providerRecovery.actionProvider !== "microsoft" || microsoftOffered)
      ? providerRecovery.actionProvider
      : null;

  const initialContactsNode =
    initialContactsEnabled && !emailExpanded ? (
      <div style={{ display: "flex", flexDirection: "column", gap: "6px", textAlign: "left", fontSize: "14px", lineHeight: "20px", color: "#5b554d" }}>
        <label style={{ display: "flex", minHeight: "44px", alignItems: "center", gap: "10px", fontWeight: 600, color: "#1d1d1f" }}>
          <Checkbox
            checked={findInitialContacts}
            disabled={providerBusy}
            onCheckedChange={(checked) => setFindInitialContacts(checked === true)}
          />
          <span>Find people I know</span>
        </label>
        <p style={{ margin: 0 }}>Use my contacts to make a shared circle. Members can see who’s in it.</p>
      </div>
    ) : null;

  const reviewerNode =
    showReviewer && !emailExpanded ? (
      <AuthProviderButton
        label="Continue as Reviewer"
        icon={<Icon icon={Shield} size="md" />}
        onClick={() => void handleReviewerLogin(true)}
        disabled={providerBusy || shouldUseNativeTestBootstrap}
        className={REVIEWER_BTN_CLASS}
      />
    ) : null;

  return (
    <>
      <NativeTestBeacon
        routeId="/login"
        marker="native-route-login"
        authState={nativeAuthState}
        dataState={nativeDataState}
        attachToBridge={(bridge) => {
          bridge.triggerReviewerLogin = () => {
            const liveConfig = getNativeTestConfig();
            const localCredentials = resolveLocalReviewerCredentials(window.location.hostname);
            if (shouldUseNativeTestBootstrap || (liveConfig.enabled && liveConfig.autoReviewerLogin)
              || autoReviewerLoginStartedRef.current
              || !canStartReviewerLogin(liveConfig, reviewModeConfig.enabled, Boolean(localCredentials))) {
              return;
            }
            autoReviewerLoginStartedRef.current = true;
            setNativeReviewerVisible(true);
            setNativeAuthState("pending");
            setNativeDataState("loading");
            setNativeErrorCode(null);
            void handleReviewerLogin(false);
          };
        }}
        errorCode={
          nativeErrorCode ??
          `cfg_${nativeTestConfig.enabled ? "1" : "0"}_${nativeTestConfig.autoReviewerLogin ? "1" : "0"}`
        }
      />
      <div className="fixed inset-0 z-10 overflow-y-auto overflow-x-hidden bg-[#faf6f0]">
        <ScreenFrame
          name="Flow1Login"
          screen={flow1Login}
          device={undefined}
          busy={providerBusy}
          microsoftOffered={microsoftOffered}
          termsHref={ROUTES.TERMS}
          privacyHref={ROUTES.PRIVACY}
          signInDestination={signInDestination}
          notice={signInStarted ? null : notice}
          recoveryMessage={!emailExpanded && providerRecovery && !providerAttempt ? providerRecovery.message : null}
          recoveryProvider={recoveryProvider}
          attentionRequired={!emailExpanded && providerAttempt?.phase === "attention_required"}
          initialContacts={initialContactsNode}
          browserHandoff={desktop
            ? <DesktopSignIn account={desktop} onAuthenticated={(token) => handleEmailAuthenticated(token)} />
            : browserHandoff ?? null}
          ssoSlot={
            !emailExpanded && showSso ? (
              <EnterpriseSsoSection redirectPath={redirectPath} disabled={providerBusy} />
            ) : null
          }
          emailSlot={
            isWeb() && !desktop ? (
              <EmailSignInSection
                disabled={Boolean(providerAttempt)}
                onBusyChange={setEmailOperationBusy}
                onExpandedChange={handleEmailExpanded}
                onAuthenticated={handleEmailAuthenticated}
              />
            ) : null
          }
          emailExpanded={emailExpanded}
          reviewerSlot={reviewerNode}
          onBack={handleBack}
          onGoogle={() => void handleProviderLogin("google", { initiator: "tap" })}
          onMicrosoft={() => void handleProviderLogin("microsoft", { initiator: "tap" })}
          onApple={() => void handleProviderLogin("apple", { initiator: "tap" })}
          onTerms={() => router.push(ROUTES.TERMS)}
          onPrivacy={() => router.push(ROUTES.PRIVACY)}
          onClearRecovery={() => setProviderRecovery(null)}
        />
      </div>
    </>
  );
}
