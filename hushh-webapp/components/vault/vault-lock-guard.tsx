"use client";

/**
 * VaultLockGuard - Protects routes requiring vault access
 * ========================================================
 *
 * SECURITY: Detects when user is authenticated but vault is locked
 * (e.g., after page refresh - React state resets but Firebase persists)
 *
 * Flow:
 * - Auth ❌ → Redirect to login
 * - Auth ✅ + Vault ❌ → Show unlock dialog
 * - Auth ✅ + Vault ✅ → Render children
 *
 * SECURITY MODEL (BYOK Compliant):
 * - The vault key is stored ONLY in React state (memory).
 * - On page refresh, React state resets, so the vault key is lost.
 * - We ONLY trust `isVaultUnlocked` from VaultContext (which checks memory state).
 * - We render children only when auth is settled and the vault is unlocked.
 * - Route continuity comes from the mounted VaultProvider's in-memory state.
 * - Cached vault presence selects the gate UI; it never authorizes access.
 */

import { VAULT_UNLOCK_TITLE } from "@/lib/vault/vault-copy";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { useCallback, useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { useRouter } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import {
  VaultAuthSessionNotReadyError,
  VaultService,
} from "@/lib/services/vault-service";
import { VaultUnlockDialog } from "./vault-unlock-dialog";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import type { BootStage } from "@/lib/boot/boot-sequence";
import { useStepProgress } from "@/lib/progress/step-progress-context";
import { useSessionChromeSuppression } from "@/lib/auth/use-session-chrome-suppression";
import { SessionVerificationRecovery } from "@/components/auth/session-verification-recovery";
import { SessionPrivacyGate } from "@/components/auth/session-privacy-gate";
import { safeWorldModelInvitationReturnPath } from "@/lib/world-model/invitation-handoff";
import {
  hasIncompleteNativeUiFlowSession,
  isNativeTestVaultBootstrapManaged,
  preferPassphraseUnlockForAutomation,
  useNativeTestConfig,
} from "@/lib/testing/native-test";

// ============================================================================
// Types
// ============================================================================

interface VaultLockGuardProps {
  children: React.ReactNode;
}

const VAULT_PRESENCE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

// ============================================================================
// Component
// ============================================================================

export function VaultLockGuard({ children }: VaultLockGuardProps) {
  const { isVaultUnlocked, unlockVault, ownerTokenStatus, retryOwnerTokenRenewal } = useVault();
  const router = useRouter();
  const nativeTestConfig = useNativeTestConfig();
  const nativeTestBootstrapManaged =
    isNativeTestVaultBootstrapManaged(nativeTestConfig);
  const nativeUiFlowResumePending = hasIncompleteNativeUiFlowSession();
  const holdRouteForNativeTest =
    nativeTestBootstrapManaged || nativeUiFlowResumePending;
  const isNativePlatform = Capacitor.isNativePlatform();
  const skipGeneratedDefaultUnlock =
    preferPassphraseUnlockForAutomation(nativeTestConfig);

  const {
    user,
    userId,
    loading: authLoading,
    retrySessionVerification,
    sessionVerificationRequired,
    signOut,
  } = useAuth();
  const lastUserIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (userId) lastUserIdRef.current = userId;
  }, [userId]);
  const { beginTask, completeTaskStep, endTask } = useStepProgress();
  const [hasVault, setHasVault] = useState<boolean | null>(null);
  const [vaultCheckFailed, setVaultCheckFailed] = useState(false);
  const vaultRecoveryAttemptRef = useRef(0);
  const [revealedUserId, setRevealedUserId] = useState<string | null>(null);
  const [canRetainMountedRoute, setCanRetainMountedRoute] = useState(true);
  const disableRouteRetention = useCallback(() => setCanRetainMountedRoute(false), []);
  const canRevealUnlockedPage = isVaultUnlocked && ownerTokenStatus === "valid" &&
    !authLoading && !sessionVerificationRequired;
  useEffect(() => {
    if (canRevealUnlockedPage) setRevealedUserId(userId);
    else if (!isVaultUnlocked) setRevealedUserId(null);
  }, [canRevealUnlockedPage, isVaultUnlocked, userId]);

  // Preserve route/component state behind a hidden, inert boundary while a
  // previously admitted session revalidates or renews its authority.
  const renderSessionGate = (gate: React.ReactNode) => (
    <>
      <div
        style={{ display: canRevealUnlockedPage ? "contents" : "none" }}
        inert={!canRevealUnlockedPage}
        aria-hidden={!canRevealUnlockedPage}
      >
        {canRevealUnlockedPage || (canRetainMountedRoute && isVaultUnlocked && userId === revealedUserId) ? children : null}
      </div>
      {gate ? <SessionPrivacyGate onModalUnavailable={disableRouteRetention}>
        {gate}
      </SessionPrivacyGate> : null}
    </>
  );
  // A waiting session is held on the one boot surface. The top-layer privacy
  // gate is only needed while a vault key is in memory: that is the only time
  // a retained route (or a portal it opened) can hold decrypted information.
  // On a cold start nothing is decrypted, and the gate's opaque top-layer
  // dialog would otherwise paint over the boot surface as a second screen.
  const sessionHold = (stage: BootStage, label: string) =>
    isVaultUnlocked
      ? renderSessionGate(
          <HushhLoader stage={stage} presentation="contained" label={label} />,
        )
      : <HushhLoader stage={stage} label={label} />;
  useSessionChromeSuppression(
    authLoading || sessionVerificationRequired ||
    (isVaultUnlocked ? ownerTokenStatus !== "valid" : !userId || vaultCheckFailed || hasVault !== false),
  );
  const [nativeAuthGraceElapsed, setNativeAuthGraceElapsed] =
    useState(!isNativePlatform);
  const [nativeVaultCheckAttempt, setNativeVaultCheckAttempt] = useState(0);
  const authStepDoneRef = useRef(false);
  const vaultStepDoneRef = useRef(false);
  const nativeReplayAttemptedRef = useRef(false);
  const PROGRESS_SCOPE = "vault-lock-guard";

  useEffect(() => {
    if (!isNativePlatform || authLoading || userId) {
      if (!isNativePlatform || userId) {
        setNativeAuthGraceElapsed(true);
      }
      return undefined;
    }
    if (nativeAuthGraceElapsed) {
      return undefined;
    }
    const timer = window.setTimeout(
      () => setNativeAuthGraceElapsed(true),
      2_000,
    );
    return () => window.clearTimeout(timer);
  }, [authLoading, isNativePlatform, nativeAuthGraceElapsed, userId]);

  useEffect(() => {
    setVaultCheckFailed(false);
    vaultRecoveryAttemptRef.current = 0;
    if (!userId) {
      setHasVault(null);
      setNativeVaultCheckAttempt(0);
      return;
    }
    if (isVaultUnlocked) {
      setHasVault(true);
      return;
    }
    // Hydrate first paint from the shared VaultService cache (memory ->
    // session -> bootstrap) so re-mounts do not flash a loader.
    const cached = VaultService.peekVaultPresence(userId);
    // Positive presence may safely select the unlock UI. A negative cache is
    // not authority to reveal a protected route; revalidate it below.
    setHasVault(cached === true ? true : null);
    setNativeVaultCheckAttempt(0);
  }, [isVaultUnlocked, userId]);

  useEffect(() => {
    if (!vaultCheckFailed || !userId || authLoading ||
        sessionVerificationRequired || isVaultUnlocked) return;
    const delay = VAULT_PRESENCE_RETRY_DELAYS_MS[vaultRecoveryAttemptRef.current];
    if (delay === undefined) return;

    let timer: ReturnType<typeof setTimeout>;
    const retry = () => {
      if (document.visibilityState !== "visible" || !isNetworkOnline()) {
        timer = setTimeout(retry, delay);
        return;
      }
      // A failed presence read cannot authorize a route or select an unlock
      // method. Reprobe through the same service while the gate stays closed.
      vaultRecoveryAttemptRef.current += 1;
      setNativeVaultCheckAttempt((attempt) => attempt + 1);
    };
    timer = setTimeout(retry, delay);
    return () => clearTimeout(timer);
  }, [vaultCheckFailed, userId, authLoading, sessionVerificationRequired, isVaultUnlocked]);

  // Redirect unauthenticated users (side-effect outside render)
  useEffect(() => {
    if (authLoading || sessionVerificationRequired || user) return;
    if (userId) return;
    if (holdRouteForNativeTest) return;
    if (isNativePlatform && !nativeAuthGraceElapsed) return;

    if (typeof window !== "undefined") {
      const currentPath =
        window.location.pathname +
        window.location.search +
        window.location.hash;
      const returnPath = safeWorldModelInvitationReturnPath(
        currentPath,
        lastUserIdRef.current,
      );
      router.replace(`/login?redirect=${encodeURIComponent(returnPath)}`);
    }
  }, [
    authLoading,
    sessionVerificationRequired,
    user,
    holdRouteForNativeTest,
    isNativePlatform,
    nativeAuthGraceElapsed,
    router,
    userId,
  ]);

  useEffect(() => {
    if (isVaultUnlocked) {
      nativeReplayAttemptedRef.current = false;
      endTask(PROGRESS_SCOPE);
      authStepDoneRef.current = false;
      vaultStepDoneRef.current = false;
      return;
    }
    beginTask(PROGRESS_SCOPE, 2);
    authStepDoneRef.current = false;
    vaultStepDoneRef.current = false;
    return () => {
      endTask(PROGRESS_SCOPE);
    };
  }, [beginTask, endTask, isVaultUnlocked]);

  useEffect(() => {
    if (
      !nativeTestBootstrapManaged ||
      isVaultUnlocked ||
      nativeReplayAttemptedRef.current
    ) {
      return;
    }
    const bridge =
      typeof window !== "undefined" ? window.__HUSHH_NATIVE_TEST__ : null;
    if (
      bridge?.bootstrapState === "vault_unlocked" &&
      typeof bridge.replayVaultUnlock === "function"
    ) {
      nativeReplayAttemptedRef.current = true;
      bridge.replayVaultUnlock();
    }
  }, [isVaultUnlocked, nativeTestBootstrapManaged, unlockVault]);

  useEffect(() => {
    if (isVaultUnlocked || authLoading || authStepDoneRef.current) return;
    completeTaskStep(PROGRESS_SCOPE);
    authStepDoneRef.current = true;
    if (!userId) {
      endTask(PROGRESS_SCOPE);
    }
  }, [authLoading, completeTaskStep, endTask, isVaultUnlocked, userId]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | undefined;

    async function checkVaultPresence() {
      if (
        authLoading ||
        sessionVerificationRequired ||
        !userId ||
        isVaultUnlocked
      ) {
        return;
      }
      const cachedPresence = VaultService.peekVaultPresence(userId);
      // Positive presence is sufficient to show the unlock challenge. Ensure
      // local state mirrors the cache if another mount populated it between
      // renders so the guard never stays stuck on the boot surface.
      if (cachedPresence === true) {
        setHasVault(true);
        return;
      }

      vaultStepDoneRef.current = false;
      setHasVault(null);
      setVaultCheckFailed(false);
      try {
        const exists =
          cachedPresence === false
            ? await VaultService.refreshVaultPresence(userId)
            : await VaultService.checkVault(userId);
        if (!cancelled) {
          setHasVault(exists);
        }
      } catch (error) {
        if (
          error instanceof VaultAuthSessionNotReadyError &&
          nativeVaultCheckAttempt < 2
        ) {
          retryTimer = window.setTimeout(() => {
            if (!cancelled) {
              setNativeVaultCheckAttempt((attempt) => attempt + 1);
            }
          }, 400);
          return;
        }
        console.warn(
          "[VaultLockGuard] Failed to check vault existence:",
          error,
        );
        if (!cancelled) {
          // A failed read proves neither a deleted account nor an existing
          // Vault. Keep the route hidden without presenting an irrelevant
          // unlock challenge, and give the user a way to recover or leave.
          setVaultCheckFailed(true);
        }
      }
    }

    void checkVaultPresence();

    return () => {
      cancelled = true;
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
      }
    };
  }, [
    authLoading,
    isNativePlatform,
    isVaultUnlocked,
    nativeVaultCheckAttempt,
    sessionVerificationRequired,
    userId,
  ]);

  useEffect(() => {
    if (
      isVaultUnlocked ||
      authLoading ||
      !userId ||
      hasVault === null ||
      vaultStepDoneRef.current
    ) {
      return;
    }
    completeTaskStep(PROGRESS_SCOPE);
    vaultStepDoneRef.current = true;
    endTask(PROGRESS_SCOPE);
  }, [
    authLoading,
    completeTaskStep,
    endTask,
    hasVault,
    isVaultUnlocked,
    userId,
  ]);

  // ============================================================================
  // FAST PATH: only the current VaultProvider's in-memory key + owner token
  // state may authorize protected children. A historical "unlocked once"
  // signal cannot prove the key survived a provider remount or Fast Refresh.
  // ============================================================================
  const bootstrapState =
    typeof window !== "undefined"
      ? (window.__HUSHH_NATIVE_TEST__?.bootstrapState ?? "")
      : "";

  if (nativeTestBootstrapManaged && bootstrapState === "uid_mismatch") {
    return (
      <div
        role="alert"
        className="flex min-h-[50vh] items-center justify-center px-6 text-center text-sm text-muted-foreground"
      >
        Reviewer session unavailable. Verify the UAT reviewer account
        configuration.
      </div>
    );
  }

  // Auth validation is the outer security boundary. A cached in-memory vault
  // must never bypass it while a foreground/deletion check is in progress.
  if (authLoading) {
    return sessionHold("session", "Checking session...");
  }

  // An ordinary network/backend outage cannot prove that a remotely deleted
  // account is still live. Keep every decrypted/cached Vault surface hidden,
  // but retain the identity so the user can recover without a destructive
  // automatic logout when connectivity returns.
  if (sessionVerificationRequired) {
    return renderSessionGate(
      <SessionVerificationRecovery
        onRetry={retrySessionVerification}
        onSignOut={() => void signOut({ skipFcmCleanup: true })}
      />
    );
  }

  if (isVaultUnlocked) {
    if (ownerTokenStatus === "renewing") {
      return sessionHold("reconnect", "Reconnecting securely...");
    }
    if (ownerTokenStatus !== "valid") {
      return renderSessionGate(<SessionVerificationRecovery
        onRetry={() => void retryOwnerTokenRenewal()}
        onSignOut={() => void signOut({ skipFcmCleanup: true })}
      />);
    }
    return renderSessionGate(null);
  }

  // ============================================================================
  // SLOW PATH: Vault not unlocked, need to check auth and show appropriate UI
  // ============================================================================

  // No user - redirect to login
  if (!user) {
    if (
      holdRouteForNativeTest ||
      (isNativePlatform && !nativeAuthGraceElapsed)
    ) {
      return <HushhLoader stage="session" label="Restoring reviewer session..." />;
    }
    return (
      <HushhLoader stage="redirect" label="Redirecting to login..." holdThroughNavigation />
    );
  }

  if (vaultCheckFailed) {
    return renderSessionGate(
      <SessionVerificationRecovery
        onRetry={() => {
          vaultRecoveryAttemptRef.current = 0;
          setVaultCheckFailed(false);
          setNativeVaultCheckAttempt((attempt) => attempt + 1);
        }}
        onSignOut={() => void signOut({ skipFcmCleanup: true })}
      />
    );
  }

  if (hasVault === null) {
    return <HushhLoader stage="vault" label="Checking vault..." />;
  }

  if (hasVault === false) {
    return <>{children}</>;
  }

  if (nativeTestBootstrapManaged) {
    // UITest-only: NativeTestBootstrap unlocks via passphrase while we show a loader.
    if (bootstrapState === "vault_error" || bootstrapState === "auth_error") {
      // Fall through to passphrase-only unlock dialog below.
    } else {
      return <HushhLoader stage="vault" label="Preparing vault access…" />;
    }
  }

  // User exists but vault is locked. This is a focused credential gate, not
  // a route overlay: it uses the unlock dialog's opaque hard-gate canvas so
  // persistent app chrome, the Agent Bar, and the route underneath never
  // compete with credential entry.
  return (
    <VaultUnlockDialog
      user={user}
      open
      dismissible={false}
      surfaceVariant="hard_gate"
      enableGeneratedDefault={!skipGeneratedDefaultUnlock}
      title={VAULT_UNLOCK_TITLE}
      description="Open your private information to continue."
      onSuccess={() => undefined}
      // Escape hatch for the HARD gate only: a user who forgot their vault
      // password has no other way out (the focused credential surface
      // covers persistent chrome). signOut() fully clears the session and
      // redirects to the welcome screen. Not passed by the dismissible
      // top-bar unlock (there the user can just close the sheet).
      onSignOut={() => signOut()}
    />
  );
}
