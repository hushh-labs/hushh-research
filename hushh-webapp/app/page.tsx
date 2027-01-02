"use client";

import dynamic from "next/dynamic";
import { Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { SessionVerificationRecovery } from "@/components/auth/session-verification-recovery";
import { hasPriorWebAuthSessionHint } from "@/lib/auth/session-owner";
import { useAuth } from "@/lib/firebase/auth-context";
import { useSessionHydration } from "@/lib/auth/use-session-hydration";
import { OnboardingLocalService } from "@/lib/services/onboarding-local-service";
import { isDesktopRuntime } from "@/lib/desktop/runtime";
import { setLocalWorkspaceActive } from "@/lib/desktop/local-principal";
import { useAccountPlacement } from "@/lib/desktop/use-account-placement";
import { useLocalPrincipal } from "@/lib/desktop/use-local-principal";
import { useLocalWorkspaceActive } from "@/lib/desktop/use-local-workspace";
import { useMigrationVerificationSync } from "@/lib/desktop/use-migration-verification-sync";
import { LocalAccountPlacementBanner } from "@/components/local-one/local-account-placement";
import { IntroStep } from "@/components/onboarding/IntroStep";
import { INVITE_TO_ONE_PATH, normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";
import { buildLoginHrefWithAttribution } from "@/lib/referral/attribution-handoff";
import { PostAuthRouteService } from "@/lib/services/post-auth-route-service";
import { AuthService } from "@/lib/services/auth-service";
import { VaultService } from "@/lib/services/vault-service";
import { VaultLockGuard } from "@/components/vault/vault-lock-guard";
import { PhoneMandateGuard } from "@/components/auth/phone-mandate-guard";
import { ProtectedChatEntry } from "@/components/onboarding/protected-chat-entry";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { SandboxCutoverStatusPill } from "@/components/connections/hussh-pods-cloud-card";
import { useVault } from "@/lib/vault/vault-context";
import { isDurableAgentConversationId } from "@/lib/agent/agent-chat-turn-watch";

// Only the desktop app loads these screens.
const LocalEntry = dynamic(() =>
  import("@/components/local-one/local-entry").then((module) => module.LocalEntry),
);

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function HomeContent() {
  const router = useRouter();
  const { replace } = router;
  // The packaged app answers a document load at any address with this page, so
  // it can be running at /login/ (for example after a reload on that screen).
  const isServedAtLogin = normalizeStaticExportPathname(usePathname() || "/") === ROUTES.LOGIN;
  const searchParams = useSearchParams();
  const redirectPath = searchParams.get("redirect") || "";
  const requestedConversation = (searchParams.get("conversation") || "").trim();
  const conversationReturnTo = isDurableAgentConversationId(requestedConversation)
    ? `${ROUTES.HOME}?${new URLSearchParams({ conversation: requestedConversation }).toString()}`
    : "";
  const inviteMarkers = searchParams.getAll("invite");
  const isOneInvitation =
    inviteMarkers.length === 1 && inviteMarkers[0] === "one" && !redirectPath;
  const loginReturnTo =
    redirectPath ||
    conversationReturnTo ||
    (isOneInvitation ? INVITE_TO_ONE_PATH : searchParams.get("return_to") ?? "");
  const loginUrl = loginReturnTo
    ? `${ROUTES.LOGIN}?redirect=${encodeURIComponent(loginReturnTo)}`
    : ROUTES.LOGIN;

  const {
    user,
    userId: ownerId,
    loading: authLoading,
    phoneNumber,
    sessionVerificationRequired,
    retrySessionVerification,
    signOut,
  } = useAuth();
  const hydrating = useSessionHydration();
  const loading = hydrating || authLoading;
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const isDesktop = isDesktopRuntime();
  const localPrincipal = useLocalPrincipal();
  const localWorkspaceActive = useLocalWorkspaceActive();
  useMigrationVerificationSync({
    ownerId,
    cloudVaultKey: vaultKey,
    vaultOwnerToken,
    enabled: Boolean(user && isVaultUnlocked && !localWorkspaceActive),
  });
  const hasLocalProfile = isDesktop && localPrincipal.status === "local";
  const inSignedInLocalWorkspace = Boolean(
    isDesktop && user && localWorkspaceActive,
  );
  const placement = useAccountPlacement({
    enabled: Boolean(isDesktop && user && !loading && !sessionVerificationRequired && !localWorkspaceActive),
    ownerId,
  });
  const [routingError, setRoutingError] = useState(false);
  const [routingAttempt, setRoutingAttempt] = useState(0);
  const [authenticatedRootReady, setAuthenticatedRootReady] = useState(false);
  const [hasSessionHint, setHasSessionHint] = useState(false);
  const [cachedVaultOwnerId, setCachedVaultOwnerId] = useState<string | null>(null);
  const activeResolutionRef = useRef<string | null>(null);
  const hasExplicitRedirect = Boolean(
    redirectPath && redirectPath !== ROUTES.HOME,
  );

  useIsomorphicLayoutEffect(() => {
    setHasSessionHint(hasPriorWebAuthSessionHint());
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!ownerId) {
      setCachedVaultOwnerId(null);
      return;
    }
    setCachedVaultOwnerId(
      VaultService.peekVaultPresence(ownerId) === true ? ownerId : null,
    );
  }, [ownerId]);

  // Only hold the full-screen wake splash during auth initialization when this
  // browser is restoring a prior session (or arriving via an invitation /
  // explicit deep link). Fresh signed-out visitors land straight on IntroStep
  // with zero agent-wake delay.
  const isReturningUser = Boolean(user) || hasSessionHint;
  const shouldHoldSessionBoot =
    isOneInvitation || hasExplicitRedirect || isReturningUser;
  // The admission read remains authoritative and continues in the background,
  // but an already-unlocked owner OR a returning locked owner with cached
  // positive vault presence does not need to stare at a full-screen loader
  // while that read settles. VaultLockGuard still blocks all protected
  // children until the owner unlocks the vault, and background redirects or
  // admission errors still take over fail-closed. Explicit deep links keep
  // the blocking route-resolution behavior, and so does Chat while this page is
  // still at /login/, where the shell has no bottom bar to give it.
  const canRenderAuthenticatedChatImmediately = Boolean(
    user && isVaultUnlocked && !hasExplicitRedirect && !isServedAtLogin,
  );
  const canRenderVaultUnlockImmediately = Boolean(
    user &&
      !isVaultUnlocked &&
      !hasExplicitRedirect &&
      ownerId &&
      cachedVaultOwnerId === ownerId,
  );
  const canRenderAuthenticatedRootImmediately = Boolean(
    canRenderAuthenticatedChatImmediately || canRenderVaultUnlockImmediately,
  );

  // Debug helper opens the public introduction with the One invitation context.
  useEffect(() => {
    if (process.env.NODE_ENV === "production") return;
    if (typeof window === "undefined") return;

    (window as any).resetOnboardingMarketing = async () => {
      await OnboardingLocalService.clearMarketingSeen();
      router.replace(INVITE_TO_ONE_PATH);
    };

    return () => {
      delete (window as any).resetOnboardingMarketing;
    };
  }, [router]);

  useEffect(() => {
    if (!user && localWorkspaceActive) {
      setLocalWorkspaceActive(false);
    }
  }, [localWorkspaceActive, user]);

  useEffect(() => {
    if (loading || sessionVerificationRequired || !ownerId || inSignedInLocalWorkspace) {
      if (!ownerId) activeResolutionRef.current = null;
      return;
    }

    const userId = ownerId;
    const resolutionKey = JSON.stringify([
      userId,
      phoneNumber,
      redirectPath,
      routingAttempt,
    ]);
    if (activeResolutionRef.current === resolutionKey) return;
    activeResolutionRef.current = resolutionKey;
    setAuthenticatedRootReady(false);
    setRoutingError(false);
    let cancelled = false;
    let settled = false;

    void (async () => {
      // A Firebase session can still be restoring a few frames after a fresh
      // sign-in or a referral redirect. A single null read here used to fail
      // this whole resolution hard ("Unable to verify setup progress"); wait
      // briefly and retry once before treating it as a genuine sign-out.
      const idToken = await AuthService.getIdTokenWithRetry();
      if (!idToken) {
        throw new Error("Native session did not provide an ID token.");
      }
      const nextPath = await PostAuthRouteService.resolveAfterLogin({
        userId,
        redirectPath: redirectPath || undefined,
        idToken,
        phoneNumber,
      });
      if (cancelled || activeResolutionRef.current !== resolutionKey) return;
      settled = true;
      if (nextPath === ROUTES.HOME) {
        // Admission only means "already home" at the root address. Left at
        // /login/, the shell keeps sign-in chrome and never shows the bottom bar.
        if (isServedAtLogin) replace(ROUTES.HOME);
        setAuthenticatedRootReady(true);
        return;
      }
      replace(nextPath);
    })().catch((error) => {
      if (cancelled || activeResolutionRef.current !== resolutionKey) return;
      settled = true;
      console.warn("[Home] Failed to resolve authenticated entry:", error);
      setRoutingError(true);
    });

    return () => {
      cancelled = true;
      // An interrupted attempt must be restartable, including StrictMode's
      // setup/cleanup replay. Only a settled resolution may be deduplicated.
      if (!settled && activeResolutionRef.current === resolutionKey) {
        activeResolutionRef.current = null;
      }
    };
  }, [
    inSignedInLocalWorkspace,
    isServedAtLogin,
    loading,
    phoneNumber,
    redirectPath,
    replace,
    routingAttempt,
    sessionVerificationRequired,
    ownerId,
  ]);

  if (!user && !sessionVerificationRequired && isDesktop) {
    if (loading) return <HushhLoader stage="session" label="Opening One" />;
    return <LocalEntry />;
  }

  if (inSignedInLocalWorkspace) {
    return (
      <LocalEntry
        signedIn
        placement={placement}
        onOpenCloud={() => setLocalWorkspaceActive(false)}
        onSetupCloud={() => {
          setLocalWorkspaceActive(false);
          router.push(ROUTES.ONE_SETUP);
        }}
      />
    );
  }

  // Keep an early tap and the animation timeline when session restoration
  // confirms the visitor is signed out. The readiness beacon mounts last.
  const welcome = (
    <div className="contents" data-guest-entry-fallback={loading ? "" : undefined}>
      <IntroStep loginHref={loginUrl} onLogin={() => router.push(buildLoginHrefWithAttribution(loginUrl))} />
      {!loading && (
        <NativeTestBeacon
          routeId="/"
          marker="native-route-home"
          authState="anonymous"
          dataState="loaded"
        />
      )}
    </div>
  );

  if (loading && shouldHoldSessionBoot) {
    return (
      <HushhLoader
        stage="session"
        label={isReturningUser ? "Opening One" : "Preparing welcome"}
      />
    );
  }
  if (loading) return welcome;

  if (sessionVerificationRequired) {
    return (
      <SessionVerificationRecovery
        onRetry={retrySessionVerification}
        onSignOut={() => void signOut({ skipFcmCleanup: true })}
      />
    );
  }

  if (user) {
    if (routingError) {
      return (
        <SessionVerificationRecovery
          onRetry={() => {
            activeResolutionRef.current = null;
            setRoutingAttempt((attempt) => attempt + 1);
          }}
          onSignOut={() => void signOut({ skipFcmCleanup: true })}
        />
      );
    }
    if (!authenticatedRootReady && !canRenderAuthenticatedRootImmediately) {
      return isVaultUnlocked ? (
        <HushhLoader stage="workspace" label="Opening chat" />
      ) : (
        <HushhLoader stage="vault" label="Checking vault" />
      );
    }
    const showDesktopPlacementBanner =
      isDesktop &&
      (hasLocalProfile ||
        (placement.status === "resolved" &&
          placement.kind !== "hussh_pods" &&
          placement.kind !== "byoc"));
    const signedInWorkspace = (
      <>
        <NativeTestBeacon
          routeId="/"
          marker="native-route-home"
          authState="authenticated"
          dataState="loaded"
        />
        <VaultLockGuard>
          <PhoneMandateGuard>
            <ProtectedChatEntry key={ownerId} returnTo={searchParams.get("return_to")}>
              <SandboxCutoverStatusPill />
              <Suspense
                fallback={
                  <HushhLoader stage="workspace" label="Loading chat" />
                }
              >
                <AgentChatWorkspace />
              </Suspense>
            </ProtectedChatEntry>
          </PhoneMandateGuard>
        </VaultLockGuard>
      </>
    );
    if (!showDesktopPlacementBanner) {
      return signedInWorkspace;
    }
    return (
      <div className="flex h-dvh min-h-0 flex-col">
        <LocalAccountPlacementBanner
          mode="cloud"
          placement={placement}
          onOpenLocal={hasLocalProfile ? () => setLocalWorkspaceActive(true) : undefined}
          onSetupCloud={() => router.push(ROUTES.ONE_SETUP)}
        />
        <div className="min-h-0 flex-1">{signedInWorkspace}</div>
      </div>
    );
  }

  return welcome;
}

export default function Home() {
  return (
    <>
      <Suspense
        fallback={
          isDesktopRuntime() ? (
            <HushhLoader stage="session" label="Opening One" />
          ) : (
            <div data-guest-entry-fallback="" className="contents">
              <IntroStep />
            </div>
          )
        }
      >
        <HomeContent />
      </Suspense>
    </>
  );
}
