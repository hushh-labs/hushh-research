"use client";

import { hasExplicitIncompleteSetup } from "@/lib/onboarding/onboarding-journey-phase";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Capacitor } from "@capacitor/core";

import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { SessionVerificationRecovery } from "@/components/auth/session-verification-recovery";
import { useAuth } from "@/hooks/use-auth";
import { useSessionHydration } from "@/lib/auth/use-session-hydration";
import {
  buildOneChatEntry,
  isOneSetupCapabilityRoute,
  isCapabilityOnboardingRoute,
  isOnboardingAdmissionExemptRoute,
  isOneSetupNavigationRoute,
  isOneSetupSurfaceRoute,
  normalizeStaticExportPathname,
  normalizeInvitationReturnTo,
  resolveOneSetupCompletionTarget,
  ROUTES,

} from "@/lib/navigation/routes";
import { isPooledSandboxSwitchAvailable } from "@/lib/one/owner-cloud";
import {
  PreVaultUserStateService,
  type PreVaultUserState,
} from "@/lib/services/pre-vault-user-state-service";
import { OneSetupCompletionHintService } from "@/lib/services/one-setup-completion-hint-service";
import { PreVaultSensitiveDraftService } from "@/lib/services/pre-vault-sensitive-draft-service";
import { useSessionChromeSuppression } from "@/lib/auth/use-session-chrome-suppression";
import { resolveProfilePaneUrlState } from "@/lib/navigation/profile-pane";
import { safeWorldModelInvitationReturnPath } from "@/lib/world-model/invitation-handoff";

const SETUP_REDIRECT_RETRY_MS = 1200;
const pendingSession = {
  userId: null,
  loading: true,
  sessionVerificationRequired: false,
};
const SETUP_REDIRECT_FAILURE_MS = 2400;
const SETUP_BOOTSTRAP_RETRY_MS = 300;

/**
 * The upper bound on the admission check.
 *
 * The catch below handles a bootstrap read that REJECTS. It cannot help with one
 * that simply never returns, and that is the case a first-run person actually
 * hits: the first paint fans out fourteen database-backed routes against a pool
 * of four, so calls queue behind an acquire timeout rather than failing. Measured
 * 2026-08-28, one load produced ten pool-acquire timeouts and a single call that
 * took 125 seconds. Without a bound here the person sits on "Checking setup..."
 * with no error and no way forward, which is how this shipped unnoticed: nothing
 * crashed.
 *
 * Slightly longer than the server's own 60s acquire deadline, so a request that
 * is merely slow still wins and only a genuine hang trips this.
 */
const SETUP_ADMISSION_TIMEOUT_MS = 70_000;

function waitForBootstrapRetry(): Promise<void> {
  return new Promise((resolve) =>
    setTimeout(resolve, SETUP_BOOTSTRAP_RETRY_MS),
  );
}

class SetupAdmissionTimeout extends Error {
  constructor() {
    super("Setup admission check timed out");
    this.name = "SetupAdmissionTimeout";
  }
}

/**
 * Resolve with the work, or reject once the bound elapses. Rejecting routes a
 * hang into the existing catch, which already clears the loader and offers a
 * retry, so a stall becomes a visible, recoverable state instead of a forever
 * spinner.
 */
function withAdmissionTimeout<T>(work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SetupAdmissionTimeout()), SETUP_ADMISSION_TIMEOUT_MS);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}


function admissionAllowsCurrentRoute(params: {
  state: PreVaultUserState;
  pathname: string;
  setupSurface: boolean;
}): boolean {
  const { pathname, setupSurface, state } = params;
  // Explicitly unfinished owners complete protected entry at the chat root.
  return (
    !hasExplicitIncompleteSetup(state) ||
    setupSurface ||
    isCapabilityOnboardingRoute(state.onboardingActiveCapability, pathname)
  );
}

/**
 * App-wide authenticated onboarding admission gate.
 *
 * Next proxy cannot verify the browser's Firebase session or memory-only vault
 * state. This client boundary therefore owns the mutable journey decision once
 * for every route family. The durable pre-vault record is the root authority;
 * Finance/Kai preferences and query parameters never resolve or widen it.
 */
export function OnboardingJourneyGuard({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname() || "/";
  const normalizedGuardPathname = normalizeStaticExportPathname(pathname);
  const router = useRouter();
  const auth = useAuth();
  const { retrySessionVerification, signOut } = auth;
  const hydrating = useSessionHydration();
  const {
    userId,
    loading: authLoading,
    sessionVerificationRequired,
  } = hydrating ? pendingSession : auth;
  const [urlSearchNonce, setUrlSearchNonce] = useState(0);
  const setupSurface = isOneSetupSurfaceRoute(pathname);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [redirecting, setRedirecting] = useState(false);
  const redirectTargetRef = useRef<string | null>(null);
  const redirectWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  // Re-evaluate `/one?profile_pane=1` escape-hatch exemption when the profile
  // pane opens or closes via History API `popstate` without changing pathname.
  useEffect(() => {
    if (typeof window === "undefined" || normalizedGuardPathname !== ROUTES.ONE_HOME) {
      return;
    }
    const onPopState = () => setUrlSearchNonce((value) => value + 1);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [normalizedGuardPathname]);

  // Read query/hash from window after commit (inside effects) instead of during
  // render: in Next.js App Router transitions, `usePathname()` can render the
  // next pathname before `window.location.search` updates on client `router.push`,
  // which previously dropped query params like `?locationChatSetup=...` on
  // `/one/welcome?return_to=...` redirects. Also avoids `useSearchParams` so
  // static prerender of `/_not-found` stays clean.
  const readCurrentHref = useCallback(() => {
    if (typeof window === "undefined") return pathname;
    return `${pathname}${window.location.search}${window.location.hash}`;
  }, [pathname]);
  const currentHref = useMemo(
    () => (urlSearchNonce >= 0 ? readCurrentHref() : readCurrentHref()),
    [readCurrentHref, urlSearchNonce],
  );
  // `/profile` and `/one/profile` redirect to `/one?profile_pane=1` in web
  // proxy. Keep that open profile pane exempt after hydration so a failed
  // setup or bootstrap dependency can never trap a signed-in user away from
  // sign-out or account deletion.
  const profilePaneEscape = Boolean(
    !hydrating &&
      normalizedGuardPathname === ROUTES.ONE_HOME &&
      resolveProfilePaneUrlState(
        new URL(currentHref, "https://one.local").searchParams,
      ).open,
  );
  const exempt = isOnboardingAdmissionExemptRoute(pathname) || profilePaneEscape;
  const cachedState = userId
    ? (PreVaultUserStateService.getCachedBootstrapState?.(userId) ?? null)
    : null;
  // Honor the durable positive latch even when a session cache exists. The
  // latch is positive-only and is cleared in lockstep with any authoritative
  // `setupCompleted === false` read, so it never contradicts a genuine
  // incomplete state — but it DOES override a stale/transient cache value that
  // would otherwise re-force setup on every navigation for the whole session.
  const persistentSetupResolved = Boolean(
    userId && OneSetupCompletionHintService.isResolved(userId),
  );
  const cachedAdmissionAllowsCurrentRoute = Boolean(
    (persistentSetupResolved ||
    (cachedState &&
      admissionAllowsCurrentRoute({
        state: cachedState,
        pathname,
        setupSurface,
      }))),
  );
  // Completion is a durable admission fact. Completed owners can revisit cloud
  // configuration; an explicit invitation continuation resumes its destination.
  // Account reset/delete clears this state through the existing recovery flow.
  const setupDismissed = Boolean(
    persistentSetupResolved ||
    (cachedState && PreVaultUserStateService.isSetupResolved(cachedState)),
  );
  // Finance setup remains a valid, bounded capability entry after the one-time
  // root journey is dismissed. Root completion (including Skip) is not the
  // durable Finance completion signal. This covers BOTH the Finance
  // questionnaire route AND its portfolio-import terminal: completing the
  // questionnaire redirects to `/one/setup/finance/import`, and without that
  // route in the allowlist a root-resolved user was ejected to ONE_HOME
  // ("Opening One…" → main dashboard) instead of reaching the import step.
  const isPostRootFinanceSetup =
    normalizedGuardPathname === ROUTES.ONE_SETUP_FINANCE ||
    normalizedGuardPathname === ROUTES.ONE_SETUP_FINANCE_IMPORT ||
    normalizedGuardPathname === ROUTES.ONE_SETUP_KAI;
  // The pod-provisioning surfaces (the cloud step and the AI-access step, i.e.
  // SETUP_NAVIGATION_ROUTES) configure the root private agent but are not one-time
  // onboarding capabilities: their own definition is that they "must be admitted by
  // the root journey." A setup-complete owner whose private agent is still reserved
  // must be able to reach /one/setup/cloud to provision their pod, exactly as Finance
  // stays a valid bounded entry after root completion. Without this a root-resolved
  // owner is ejected to ONE_HOME and can never provision — the 0-to-1 blocker.
  const isPodProvisioningSurface = isOneSetupNavigationRoute(pathname);
  // Resume only at completed journey terminals. Cloud setup and its OAuth
  // callback retain their own continuation authority, even with return_to set.
  const resumesInvitation = Boolean(
    (normalizedGuardPathname === ROUTES.ONE_SETUP ||
      normalizedGuardPathname === ROUTES.ONE_SETUP_CONNECTIONS) &&
      normalizeInvitationReturnTo(
        new URL(currentHref, "https://one.local").searchParams.get("return_to"),
      ),
  );
  const shouldEjectSetupSurface = Boolean(
    setupSurface &&
      normalizedGuardPathname !== ROUTES.ONE_SETUP &&
      setupDismissed &&
      !isPostRootFinanceSetup &&
      (!isPodProvisioningSurface || resumesInvitation) &&
      !isOneSetupCapabilityRoute(pathname),
  );

  useEffect(() => {
    let cancelled = false;

    function clearRedirectWatchdog() {
      if (redirectWatchdogRef.current === null) return;
      clearTimeout(redirectWatchdogRef.current);
      redirectWatchdogRef.current = null;
    }

    clearRedirectWatchdog();
    setRedirecting(false);

    async function verifyAdmission() {
      if (authLoading || sessionVerificationRequired) return;
      if (!userId || exempt) {
        redirectTargetRef.current = null;
        setError(false);
        setChecking(false);
        return;
      }
      if (setupSurface) {
        // First onboarding and known capability handoffs are admitted. A
        // dismissed user who reaches the setup hub (browser/OS back, history,
        // direct URL, or stale navigation) continues to its safe return target;
        // capability routes must remain reachable so their own coordinators can
        // resolve completed entries to the capability workspace.
        if (shouldEjectSetupSurface) {
          const completionTarget = resolveOneSetupCompletionTarget(
            new URL(readCurrentHref(), "https://one.local").searchParams.get("return_to"),
            PreVaultSensitiveDraftService.hasFinanceIntent(userId),
          );
          if (redirectTargetRef.current !== completionTarget) {
            redirectTargetRef.current = completionTarget;
            setRedirecting(true);
            router.replace(completionTarget);
          }
          return;
        }
        redirectTargetRef.current = null;
        setError(false);
        setChecking(false);
        return;
      }

      // Setup completion is a one-time, non-sensitive admission fact. Hydrate
      // it synchronously from the user-scoped positive latch so a returning
      // user does not wait on the same bootstrap request after every WebView or
      // browser restart. Explicit backend-incomplete responses and sign-out
      // clear this latch; vault keys and owner tokens remain memory-only.
      if (persistentSetupResolved) {
        redirectTargetRef.current = null;
        setError(false);
        setChecking(false);
        return;
      }

      // A fresh session record is already sufficient to admit this route.
      // Do not toggle checking on every client navigation: it adds two root
      // renders and competes with the nested vault/phone guards despite no
      // network work being required.
      if (
        cachedState &&
        admissionAllowsCurrentRoute({
          state: cachedState,
          pathname,
          setupSurface,
        })
      ) {
        redirectTargetRef.current = null;
        setError(false);
        setChecking(false);
        return;
      }

      // Native WKWebView evicts localStorage across launches (iosScheme
      // "App"), so the positive latch can be cold even for a resolved user on
      // relaunch. Restore it from durable native storage before paying for a
      // network bootstrap; this also prevents a transient cold-start read from
      // re-trapping a resolved user on the setup hub. Native-only: web
      // localStorage persists, so there is nothing to rehydrate there.
      if (!cachedState && Capacitor.isNativePlatform()) {
        const restored =
          await OneSetupCompletionHintService.hydrateFromNative(userId);
        if (cancelled) return;
        if (restored) {
          redirectTargetRef.current = null;
          setError(false);
          setChecking(false);
          return;
        }
      }

      setChecking(true);
      setError(false);
      try {
        let state = cachedState;
        if (!state) {
          try {
            state = await withAdmissionTimeout(
              PreVaultUserStateService.bootstrapState(userId),
            );
          } catch {
            // Native auth restoration and cross-tab web auth can publish the
            // user before the token provider or proxy is ready. Retry once
            // with a forced read; never create an unbounded setup loop.
            await waitForBootstrapRetry();
            if (cancelled) return;
            state = await withAdmissionTimeout(
              PreVaultUserStateService.bootstrapState(userId, { force: true }),
            );
          }
        }
        if (cancelled) return;
        // A missing legacy mirror is not evidence that an established account
        // is incomplete. New journeys write setupCompleted=false and a versioned
        // phase, so only explicit durable state activates the hard gate.
        if (admissionAllowsCurrentRoute({ state, pathname, setupSurface })) {
          redirectTargetRef.current = null;
          setChecking(false);

          // Bootstrap state is session-cached and updated through the journey
          // services on every local mutation/callback. Do not re-fetch it on
          // every route change; explicit recovery and terminal settlement use
          // the force-refresh path and expected-version guard instead.
          return;
        }

        const invitationReturnPath = safeWorldModelInvitationReturnPath(readCurrentHref(), userId);
        const redirectTarget = buildOneChatEntry(invitationReturnPath);
        if (redirectTargetRef.current === redirectTarget) {
          return;
        }
        redirectTargetRef.current = redirectTarget;
        setRedirecting(true);
        router.replace(redirectTarget);
        // Keep the redirect inside the App Router. A document navigation here
        // would destroy the memory-only vault key and could re-enter this gate
        // indefinitely. Retry once, then expose a recoverable error.
        redirectWatchdogRef.current = setTimeout(() => {
          if (cancelled || typeof window === "undefined") return;
          if (
            window.location.pathname === ROUTES.HOME ||
            (isPooledSandboxSwitchAvailable() && isOneSetupSurfaceRoute(window.location.pathname))
          ) {
            setRedirecting(false);
            setChecking(false);
            return;
          }
          router.replace(redirectTarget);
          redirectWatchdogRef.current = setTimeout(() => {
            if (cancelled || typeof window === "undefined") return;
            if (
              window.location.pathname === ROUTES.HOME ||
              (isPooledSandboxSwitchAvailable() && isOneSetupSurfaceRoute(window.location.pathname))
            ) {
              setRedirecting(false);
              setChecking(false);
              return;
            }
            redirectTargetRef.current = null;
            setRedirecting(false);
            setChecking(false);
            setError(true);
          }, SETUP_REDIRECT_FAILURE_MS);
        }, SETUP_REDIRECT_RETRY_MS);
      } catch (cause) {
        console.warn(
          "[OnboardingJourneyGuard] Failed to verify setup admission:",
          cause,
        );
        if (!cancelled) {
          setError(!persistentSetupResolved);
          setChecking(false);
        }
      }
    }

    void verifyAdmission();
    return () => {
      cancelled = true;
      clearRedirectWatchdog();
    };
  }, [
    authLoading,
    cachedState,
    currentHref,
    exempt,
    pathname,
    normalizedGuardPathname,
    persistentSetupResolved,
    readCurrentHref,
    retryNonce,
    router,
    sessionVerificationRequired,
    setupSurface,
    shouldEjectSetupSurface,
    userId,
  ]);

  const sessionRecoveryActive = Boolean(
    !exempt && sessionVerificationRequired,
  );
  const passThrough = exempt || (!authLoading && !userId && !sessionVerificationRequired);
  const loaderActive =
    !passThrough &&
    (shouldEjectSetupSurface ||
      (checking && !cachedAdmissionAllowsCurrentRoute) ||
      authLoading ||
      redirecting);
  const [admittedUserId, setAdmittedUserId] = useState<string | null>(null);
  useEffect(() => {
    if (!userId) {
      setAdmittedUserId(null);
      return;
    }
    if (!loaderActive && !sessionRecoveryActive && !error) {
      setAdmittedUserId(userId);
    }
  }, [error, loaderActive, sessionRecoveryActive, userId]);
  const retainMountedChildren = Boolean(
    userId &&
      admittedUserId === userId &&
      cachedAdmissionAllowsCurrentRoute &&
      !shouldEjectSetupSurface &&
      !redirecting,
  );
  // Suppress the persistent shell (top tabs/back + bottom nav) while the setup
  // admission check paints its loader, so the loader never leaks the page frame.
  useSessionChromeSuppression(loaderActive || sessionRecoveryActive);

  if (sessionRecoveryActive) {
    return (
      <SessionVerificationRecovery
        onRetry={retrySessionVerification}
        onSignOut={() => void signOut({ skipFcmCleanup: true })}
      />
    );
  }
  // Profile opening over the Dashboard keeps the shape below: another shape
  // would build the whole page again on every open and close.
  if (passThrough && !profilePaneEscape) return <>{children}</>;
  if (error && !loaderActive && !passThrough) {
    return (
      <SessionVerificationRecovery
        onRetry={() => {
          setChecking(true);
          setRetryNonce((value) => value + 1);
        }}
        onSignOut={() => void signOut({ skipFcmCleanup: true })}
      />
    );
  }
  return (
    <>
      {!loaderActive || retainMountedChildren ? (
        <div
          style={{ display: loaderActive ? "none" : "contents" }}
          inert={loaderActive || undefined}
          aria-hidden={loaderActive || undefined}
        >
          {children}
        </div>
      ) : null}
      {loaderActive ? (
        <HushhLoader
          holdThroughNavigation={shouldEjectSetupSurface || redirecting}
          stage={
            shouldEjectSetupSurface
              ? "workspace"
              : redirecting
                ? "setup"
                : authLoading
                  ? "session"
                  : "setup"
          }
          label={
            shouldEjectSetupSurface
              ? "Opening One..."
              : redirecting
                ? "Returning to setup..."
                : authLoading
                  ? "Checking secure session..."
                  : "Checking setup..."
          }
        />
      ) : null}
    </>
  );
}
