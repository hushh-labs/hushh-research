/**
 * Firebase Auth Context
 * =====================
 *
 * React context provider for Firebase authentication state.
 * Provides user state, loading state, and auth methods.
 *
 * UPDATED FOR NATIVE (Capacitor):
 * - Includes 'vaultKey' and 'isAuthenticated' derived state.
 * - Handles Native Session Restoration on mount.
 * - Exposes 'checkAuth' to manually refreshing state (e.g. after Login).
 * - Clears sensitive data when app is backgrounded.
 */

"use client";

import { isNetworkOnline } from "@/lib/runtime/network-status";
import { resolveAccountLifecycleRecovery } from "@/lib/auth/account-lifecycle-recovery";
import { rememberPendingAccountDeviceDeparture, purgeConfirmedAccountDeviceDeparture, purgeDepartedAccountDevice, pendingAccountCleanupOperationId } from "@/lib/auth/account-departure-device";

import { requireUsablePhoneTestStart } from "@/lib/auth/phone-test-eligibility";

import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  ReactNode,
  useCallback,
  useRef,
  useSyncExternalStore,
} from "react";
import { User, onAuthStateChanged } from "firebase/auth";
import { auth, prepareRecaptchaVerifier, resetRecaptcha } from "./config";
import { NativeAuthRestoreEpoch } from "./native-auth-restore-epoch";
import { Capacitor } from "@capacitor/core";
import { AuthService } from "@/lib/services/auth-service";
import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { createPhoneVerificationRecovery } from "@/lib/auth/phone-verification-recovery";
import { confirmLinkedDeletion, linkedDeletionNeedsFreshProof, type LinkedDeletionInput } from "@/lib/auth/phone-linked-deletion";
import { isPhoneOwnershipConflict } from "@/lib/auth/phone-conflict-copy";
import { claimReleasedPhone } from "@/lib/auth/released-phone-claim";
import { apiErrorCode } from "@/lib/services/api-client";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { ROUTES } from "@/lib/navigation/routes";
import { OnboardingLocalService } from "@/lib/services/onboarding-local-service";
import {
  setOnboardingFlowActiveCookie,
  setOnboardingRequiredCookie,
} from "@/lib/services/onboarding-route-cookie";
import { UserLocalStateService } from "@/lib/services/user-local-state-service";
import {
  clearSessionStorage,
  removeLocalItem,
} from "@/lib/utils/session-storage";
import { ApiService, type AccountIdentity } from "@/lib/services/api-service";
import { backendPhoneIsMissing, verifiedBackendPhoneNumber } from "@/lib/auth/phone-identity";
import { setObservabilityUserId } from "@/lib/observability/identity";
import { isLocalCrmBuildEnabled } from "@/lib/connected-systems/crm-product-availability";
import {
  completeNativeSessionPrivacyValidation,
  prepareNativeSessionPrivacyValidation,
  nativeProfilePreparationExpected,
  nativeProfilePreparationRevision,
  subscribeNativeProfilePreparation,
  nativeSessionPreparationRevision,
  getNativeSessionPrivacyState,
  subscribeNativeSessionPrivacy,
  type NativeSessionPrivacyState,
} from "@/lib/capacitor/session-privacy";
import {
  AUTH_SESSION_INVALIDATED_EVENT,
  authSessionInvalidationFromSiblingTabStorageEvent,
  authSessionInvalidationCodeFromFirebaseError,
  buildLoginRouteWithAuthSessionNotice,
  dispatchAuthSessionInvalidated,
  isAuthSessionInvalidationCode,
  type AuthSessionInvalidationDetail,
  type AuthSessionInvalidationCode,
} from "@/lib/auth/session-invalidation";
import {
  publishValidatedAuthSessionPrincipal,
  publishPendingAuthSessionIdentity,
  syncPriorWebAuthSessionHint,
  snapshotValidatedAuthSessionPrincipal,
  snapshotAuthSessionGeneration,
  type AccountPrincipalBinding,
  AUTH_SESSION_VERIFICATION_REQUIRED_EVENT,
  snapshotValidatedAuthSessionOwner,
  isValidatedAuthSessionOwnerCurrent,
  getAuthSessionGeneration,
  lastAdmittedOwnerFor,
  type AuthSessionVerificationRequiredDetail,
  type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";
import { inspectAccountSessionStatusResponse, waitForAccountDeletionReprobe, withinAccountSessionValidationBudget, hasJsonResponseContentType, readBoundedAccountSessionStatusBody } from "@/lib/auth/account-session-status";
import { ACCOUNT_SESSION_VALIDATION_BUDGET_MS } from "@/lib/auth/account-session-policy";
import { clearAccountDeletionActive, markAccountDeletionActive } from "@/lib/auth/account-deletion-activity";
import { shouldSkipAmbientIdentityHydrationForAutomation } from "@/lib/testing/native-test";
import { useOneConversationSession } from "@/lib/agent/one-conversation-session";
import { desktopAccount } from "@/lib/desktop/account";
import { rememberInAppNewChat } from "@/lib/agent/in-app-chat-selection";
import { settleSignOutNotifications } from "@/lib/auth/sign-out-notifications";
import { replaceWindowLocation } from "@/lib/utils/browser-navigation";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { type AccountRegistrationRecovery } from "@/lib/auth/account-registration";
import { parseAccountCleanupOperation, type AccountCleanupOperation } from "@/lib/auth/account-cleanup-operation";
import { nextRecoveryCheckDelay, recoveryPollPhase, registrationAdvancesAlone } from "@/lib/auth/account-recovery-cadence";
import { startJourneyTrace } from "@/lib/observability/journey-trace";

// Pre-compute platform check to avoid dynamic imports in callbacks
const IS_NATIVE = typeof window !== "undefined" && Capacitor.isNativePlatform();
const traceSession = startJourneyTrace("session");
const WEB_AUTH_OBSERVER_WATCHDOG_MS = 10_000;
const PHONE_RECOVERY_RETRY_DELAYS_MS = [2_000, 5_000, 15_000] as const;
const PHONE_RECOVERY_REQUEST_BUDGET_MS = 10_000;
const NATIVE_SESSION_PRIVACY_READ_BUDGET_MS = 2_000;

type AccountSessionValidationResult =
  | { outcome: "active"; principal: AccountPrincipalBinding }
  | { outcome: "unavailable"; cleanup?: AccountCleanupOperation; registration?: AccountRegistrationRecovery; departure?: AuthSessionInvalidationCode; confirmedCleanup?: AccountCleanupOperation }
  | { outcome: "terminal"; code: AuthSessionInvalidationCode };

function authInvalidationUserIdFromError(error: unknown): string | null {
  let current: unknown = error;
  const seen = new WeakSet<object>();
  for (let depth = 0; current != null && depth <= 4; depth += 1) {
    if (typeof current !== "object" || seen.has(current)) return null;
    seen.add(current);
    const candidate = current as { userId?: unknown; cause?: unknown };
    const userId = String(candidate.userId || "").trim();
    if (userId) return userId;
    current = candidate.cause;
  }
  return null;
}

function isGmailStartupRoute(): boolean {
  if (typeof window === "undefined") return false;
  const path = window.location.pathname;
  return (
    path.startsWith("/one/gmail") ||
    path.startsWith("/one/setup/gmail") ||
    path.startsWith("/one/email")
  );
}

function runWhenBrowserIsIdle(task: () => void): () => void {
  if (typeof window !== "undefined" && "requestIdleCallback" in window) {
    const requestIdle = window.requestIdleCallback as (
      callback: IdleRequestCallback,
      options?: IdleRequestOptions,
    ) => number;
    const cancelIdle = window.cancelIdleCallback as (handle: number) => void;
    const handle = requestIdle(task, { timeout: 4_000 });
    return () => cancelIdle(handle);
  }
  const timeout = globalThis.setTimeout(task, 1_000);
  return () => globalThis.clearTimeout(timeout);
}

function cachedBackendPhoneIdentity(userId: string): AccountIdentity | null {
  const snapshot = AccountIdentityService.peekCachedIdentity(userId);
  if (!snapshot || snapshot.isStale) return null;
  return verifiedBackendPhoneNumber(snapshot.data, userId) || backendPhoneIsMissing(snapshot.data, userId)
    ? snapshot.data : null;
}

function cachedBackendPhoneIsMissing(userId: string): boolean {
  return backendPhoneIsMissing(cachedBackendPhoneIdentity(userId), userId);
}

async function refreshPhoneIdentity(user: User, ownerId: string): Promise<AccountIdentity | null> {
  const readOnly = shouldSkipAmbientIdentityHydrationForAutomation();
  try {
    return await AccountIdentityService.refreshCurrentUserIdentity(user,
      readOnly ? { readOnly: true } : { force: true, requireSuccess: true });
  } catch (error) {
    if (readOnly) throw error;
    // Provider downtime cannot erase an existing app claim. A read-only
    // negative cannot confirm provider absence and must remain retryable.
    const saved = await AccountIdentityService.refreshCurrentUserIdentity(user, { readOnly: true }).catch(() => null);
    if (verifiedBackendPhoneNumber(saved, ownerId)) return saved;
    throw error;
  }
}

// ============================================================================
// Types
// ============================================================================

interface AuthContextType {
  user: User | null;
  loading: boolean;
  /** True when the backend has not authoritatively confirmed this session. */
  sessionVerificationRequired: boolean;
  accountCleanup: AccountCleanupOperation | null;
  accountRegistration: AccountRegistrationRecovery | null;
  phoneNumber: string | null;
  phoneNumberStatus: "loading" | "verified" | "missing" | "unavailable";
  /** Resolves only after the verified backend phone lookup has settled. */
  resolveVerifiedPhoneNumber: () => Promise<string | null>;
  // Derived state
  isAuthenticated: boolean;
  userId: string | null;
  accountPrincipal: AccountPrincipalBinding | null;
  // Methods
  startPhoneVerification: (
    phoneNumber: string,
    options?: { resendCode?: boolean; transport?: "sms" },
  ) => Promise<{ autoVerified: boolean; user?: User | null }>;
  confirmPhoneVerification: (otp: string) => Promise<User>;
  confirmPhoneTransfer: () => Promise<User>; confirmPhoneLinkedDeletion: (input: LinkedDeletionInput, isCurrent?: () => boolean) => Promise<User>;
  startPhoneReplacement: (
    phoneNumber: string,
    options?: { resendCode?: boolean; transport?: "sms" },
  ) => Promise<{ autoVerified: boolean; user?: User | null }>;
  confirmPhoneReplacement: (otp: string) => Promise<User>;
  signOut: (options?: {
    redirectTo?: string;
    /**
     * Limit this sign-out to the identity that initiated a destructive or
     * terminal action. If another tab switches Firebase to a different user
     * before teardown starts, that newer session must remain untouched.
     */
    expectedUserId?: string;
    /**
     * Skip client-side FCM token cleanup (backend unregister + native/web
     * deleteToken). Used by the account-deletion flow, where the backend
     * already destroys the account and its push tokens, so doing the cleanup
     * client-side is redundant work on the critical path the user waits on.
     */
    skipFcmCleanup?: boolean;
  }) => Promise<void>;
  checkAuth: () => Promise<void>; // Manually trigger auth check (e.g. after native login)
  setNativeUser: (user: User | null) => void; // Helper to manually set user state
  beginPostAuthSettlement: (user: User) => number;
  admitPostAuthSettlement: (settlementId: number) => Promise<string | null>;
  completePostAuthSettlement: (settlementId: number) => void;
  refreshUser: () => Promise<User | null>;
  retrySessionVerification: () => Promise<void>;
}

// ============================================================================
// Context
// ============================================================================

const AuthContext = createContext<AuthContextType | null>(null);

// ============================================================================
// Provider
// ============================================================================

interface AuthProviderProps {
  children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionVerificationRequired, setSessionVerificationRequired] =
    useState(false);
  const [cleanupStatus, setCleanupStatus] = useState<{ ownerId: string; operation: AccountCleanupOperation } | null>(null);
  const cleanupStatusRef = useRef(cleanupStatus);
  cleanupStatusRef.current = cleanupStatus;
  const [registrationStatus, setRegistrationStatus] = useState<{ identityUid: string; recovery: AccountRegistrationRecovery } | null>(null);
  const retainCleanupStatus = useCallback((ownerId: string, validation: AccountSessionValidationResult) => {
    if (validation.outcome === "terminal") return;
    setRegistrationStatus(current => validation.outcome === "unavailable" && validation.registration
      ? { identityUid: ownerId, recovery: validation.registration }
      : validation.outcome === "active" || validation.outcome === "unavailable" && validation.cleanup || current?.identityUid !== ownerId ? null : current);
    setCleanupStatus(current => validation.outcome === "unavailable" && validation.cleanup
      ? { ownerId, operation: validation.cleanup }
      : validation.outcome === "active" || validation.outcome === "unavailable" && validation.registration || current?.ownerId !== ownerId ? null : current);
  }, []);
  const [nativePrivacyReady, setNativePrivacyReady] =
    useState<NativeSessionPrivacyState | null>(null);
  const nativePrivacyLatestRef = useRef<NativeSessionPrivacyState | null>(null);
  const nativeCompositionRevision = useSyncExternalStore(subscribeNativeProfilePreparation, nativeProfilePreparationRevision, () => 0);
  const nativePrivacyReconcileRef = useRef<() => void>(() => undefined);
  const authGateRef = useRef({ loading, sessionVerificationRequired });
  const observedDeletionOwnerRef = useRef<AuthSessionOwnerSnapshot | null>(null);
  authGateRef.current = { loading, sessionVerificationRequired };
  const [phoneVerificationAttempt, setPhoneVerificationAttempt] = useState<{
    userId: string;
    epoch: number;
    phone: string;
    intent: "link" | "replace";
    verificationId: string;
    proofContext?: { expectedUserId: string; attemptId: string; signal?: AbortSignal };
  } | null>(null);
  const [phoneNumber, setPhoneNumber] = useState<string | null>(null);
  const [phoneNumberStatus, setPhoneNumberStatusState] = useState<AuthContextType["phoneNumberStatus"]>("loading");
  const phoneNumberStatusRef = useRef(phoneNumberStatus);
  const setPhoneNumberStatus = useCallback((status: AuthContextType["phoneNumberStatus"]) => {
    phoneNumberStatusRef.current = status;
    setPhoneNumberStatusState(status);
  }, []);

  // Hussh state
  const [userId, setUserId] = useState<string | null>(null);
  useEffect(() => void desktopAccount()?.report(userId), [userId]);

  const userRef = useRef<User | null>(null);
  const principalRef = useRef<AccountPrincipalBinding | null>(null);
  const [accountPrincipal, setAccountPrincipal] = useState<AccountPrincipalBinding | null>(null);
  const phoneNumberRef = useRef<string | null>(null);
  const phoneVerificationOwnerRef = useRef<string | null>(null);
  const phoneVerificationEpochRef = useRef(0);
  const phoneTransferProofRef = useRef<{ token: string; userId: string; epoch: number; phone: string; transferId?: string; submitted?: boolean } | null>(null);
  const requirePhoneVerificationOwner = useCallback(
    (expectedUid: string | null | undefined, expectedEpoch: number) => {
      const liveWebUid = Capacitor.isNativePlatform()
        ? expectedUid
        : AuthService.getCurrentUser()?.uid;
      if (
        !expectedUid ||
        liveWebUid !== expectedUid ||
        userRef.current?.uid !== expectedUid ||
        phoneVerificationOwnerRef.current !== expectedUid ||
        phoneVerificationEpochRef.current !== expectedEpoch
      ) {
        throw new Error("Your signed-in account changed. Start phone verification again.");
      }
    },
    [],
  );

  const phoneRecovery = useMemo(() => createPhoneVerificationRecovery({
    isNative: () => Capacitor.isNativePlatform(),
    currentUser: () => userRef.current,
    currentPhone: () => phoneNumberRef.current,
    currentOwner: () => principalRef.current?.ownerId,
    refreshIdentity: user => AccountIdentityService.refreshCurrentUserIdentity(user, { force: true, requireSuccess: true }),
    readProviderUser: uid => AuthService.reloadPhoneVerificationUser(uid),
    requireOwner: requirePhoneVerificationOwner,
    persistPhone: (user, phone) => AccountIdentityService.finalizeNativePhoneVerification(user, phone),
    attemptIsCurrent: (uid, epoch) => userRef.current?.uid === uid &&
      phoneVerificationOwnerRef.current === uid && phoneVerificationEpochRef.current === epoch,
    retireAttempt: () => {
      phoneTransferProofRef.current = null;
      phoneVerificationEpochRef.current += 1;
      phoneVerificationOwnerRef.current = null;
      setPhoneVerificationAttempt(null);
    },
  }), [requirePhoneVerificationOwner]);
  useEffect(() => () => {
    phoneTransferProofRef.current = null;
    phoneRecovery.cancelNativeStart();
  }, [phoneRecovery]);
  const { finalizeLinkedProviderPhone } = phoneRecovery;
  const verifiedPhoneResolutionRef = useRef<{
    userId: string;
    generation: number | null;
    lifetime: number;
    promise: Promise<string | null>;
  } | null>(null);
  const checkedPhoneRecoveryRef = useRef<{
    firebaseUid: string;
    ownerId: string;
    generation: number | null;
  } | null>(null);
  const authRecoveryInFlightRef = useRef(false);
  const terminalInvalidationLatchRef = useRef<{
    invalidatedUserId: string | null;
    firebaseUid: string | null;
    observedAnonymous: boolean;
  } | null>(null);
  const activeSessionValidationPromiseRef = useRef<Promise<void> | null>(null);
  // A forced validation waiting behind another; later forced calls join it until it starts.
  const queuedSessionValidationRef = useRef<{ operation: Promise<void>; epoch: number } | null>(null);
  // A web auth observer can validate a new identity while an explicit recovery
  // check for the previously published identity is still settling. Only the
  // current observer may release this gate; otherwise the old Vault can flash
  // before the new identity has been validated and published.
  const webAuthObserverPendingRef = useRef(false);
  const signOutPromiseRef = useRef<Promise<void> | null>(null);
  const signingOutUserIdRef = useRef<string | null>(null);
  // Makes a completed UID-scoped terminal sign-out idempotent. A deleting UI
  // can finish its slower local cleanup after the central invalidation handler
  // has already navigated; its fallback must not replace the reason-bearing
  // login route or show the notice twice.
  const completedScopedSignOutUserIdRef = useRef<string | null>(null);
  const postAuthSettlementEpochRef = useRef(0);
  const signOutEpochRef = useRef(0);
  const activePostAuthSettlementRef = useRef<number | null>(null);
  const pendingFreshLoginNewChatUidRef = useRef<string | null>(null);
  // Firebase JS commonly emits `null` before the native keychain/provider has
  // finished restoring. Until this flips, native restoration owns the loading
  // state and the JS listener must not publish a false signed-out transition.
  const nativeRestoreSettledRef = useRef(!IS_NATIVE);
  const nativeRestoreEpochRef = useRef(new NativeAuthRestoreEpoch());
  const phoneRecoveryLifetimeRef = useRef(0);
  useEffect(() => {
    phoneRecoveryLifetimeRef.current += 1;
    return () => { phoneRecoveryLifetimeRef.current += 1; };
  }, []);

  const applyAuthUser = useCallback((nextUser: User | null, admitted: AccountPrincipalBinding | null) => {
    if (nextUser && nextUser.uid === signingOutUserIdRef.current) return;
    const terminalLatch = terminalInvalidationLatchRef.current;
    if (nextUser && terminalLatch?.firebaseUid === nextUser.uid) {
      // A late observer/native callback from the invalidated auth generation
      // must never republish the deleted identity while sign-out is settling.
      return;
    }
    if (!nextUser && terminalLatch && !terminalLatch.observedAnonymous) {
      terminalInvalidationLatchRef.current = {
        ...terminalLatch,
        observedAnonymous: true,
      };
    } else if (
      nextUser &&
      terminalLatch?.observedAnonymous &&
      (!terminalLatch.firebaseUid ||
        nextUser.uid !== terminalLatch.firebaseUid)
    ) {
      // Do not reopen the invalidation path merely because sign-out finished.
      // A successfully validated identity published after an observed
      // anonymous state is the only event that starts a new auth generation.
      terminalInvalidationLatchRef.current = null;
    }

    const verified = nextUser && admitted?.firebaseUid === nextUser.uid ? admitted : null;
    const previous = principalRef.current;
    const principal = verified && previous?.ownerId === verified.ownerId
      && previous.firebaseUid === verified.firebaseUid && previous.accountGeneration === verified.accountGeneration
      ? previous : verified;
    const ownerId = principal?.ownerId ?? null;
    if (userRef.current?.uid !== nextUser?.uid || previous !== principal) {
      phoneRecovery.cancelNativeStart();
      phoneTransferProofRef.current = null;
      phoneVerificationOwnerRef.current = null;
      phoneVerificationEpochRef.current += 1;
      setPhoneVerificationAttempt(null);
    }
    const cachedIdentity = ownerId
      ? AccountIdentityService.peekCachedIdentity(ownerId)
      : null;
    // Publish the canonical app claim, including legacy claims without a provider phone.
    const cachedPhone = cachedIdentity?.isStale
      ? null
      : verifiedBackendPhoneNumber(cachedIdentity?.data, ownerId ?? undefined);
    // A provider refresh or expired view cache is not a phone removal event.
    const sameOwner = principal !== null && principal === previous;
    const retainedPhone = sameOwner ? phoneNumberRef.current : null;
    const confirmedMissing = Boolean(cachedIdentity && !cachedIdentity.isStale &&
      backendPhoneIsMissing(cachedIdentity.data, ownerId ?? undefined)) ||
      (sameOwner && phoneNumberStatusRef.current === "missing");
    // The SDK can expose a link before the account claim is committed.
    const nextPhoneNumber = cachedPhone || (confirmedMissing ? null : retainedPhone);
    if (nextUser) {
      completedScopedSignOutUserIdRef.current = null;
    }
    userRef.current = nextUser;
    setCleanupStatus(current => current?.ownerId === nextUser?.uid ? current : null);
    setRegistrationStatus(current => current?.identityUid === nextUser?.uid ? current : null);
    principalRef.current = principal;
    setAccountPrincipal(principal);
    if (nextUser && !principal) publishPendingAuthSessionIdentity(nextUser.uid);
    else {
      publishValidatedAuthSessionPrincipal(principal);
      syncPriorWebAuthSessionHint(principal !== null);
      if (
        principal &&
        nextUser &&
        pendingFreshLoginNewChatUidRef.current === nextUser.uid
      ) {
        pendingFreshLoginNewChatUidRef.current = null;
        rememberInAppNewChat(principal.ownerId);
      }
    }
    if (!nextUser) {
      pendingFreshLoginNewChatUidRef.current = null;
      setSessionVerificationRequired(false);
    }
    phoneNumberRef.current = nextPhoneNumber;
    setUser(nextUser);
    setUserId(ownerId);
    setPhoneNumber(nextPhoneNumber);
    setPhoneNumberStatus(nextPhoneNumber ? "verified" : !nextUser || confirmedMissing ? "missing" : "loading");
    // Binds the cross-surface analytics identity (a salted digest, never the
    // UID) so web, iOS and Android resolve to one user in GA4. Deliberately
    // not awaited: analytics identity must never sit on the auth critical path.
    void setObservabilityUserId(ownerId);
    if (nextUser && ownerId && isLocalCrmBuildEnabled()) {
      const hydrateConnectedSystems = () => {
        void import("@/lib/services/connected-systems-resource-service")
          .then(async ({ ConnectedSystemsResourceService }) => {
            await ConnectedSystemsResourceService.hydrateRegistry(ownerId);
            const authToken = await nextUser.getIdToken().catch(() => null);
            if (!authToken || userRef.current?.uid !== nextUser.uid || principalRef.current !== principal) return;
            await ConnectedSystemsResourceService.loadRegistry({
              userId: ownerId,
              authToken,
            });
          })
          .catch(() => undefined);
      };
      if (isGmailStartupRoute()) {
        runWhenBrowserIsIdle(hydrateConnectedSystems);
      } else {
        hydrateConnectedSystems();
      }
    }
  }, [setPhoneNumberStatus, phoneRecovery]);

  const resolveVerifiedPhoneNumber = useCallback(async (): Promise<
    string | null
  > => {
    const currentUser = userRef.current;
    const ownerId = principalRef.current?.ownerId;
    if (!currentUser?.uid || !ownerId) return null;
    const generation = getAuthSessionGeneration();
    const lifetime = phoneRecoveryLifetimeRef.current;
    const isCurrent = () => userRef.current?.uid === currentUser.uid && principalRef.current?.ownerId === ownerId &&
      generation === getAuthSessionGeneration() && lifetime === phoneRecoveryLifetimeRef.current;

    const cachedIdentity = AccountIdentityService.peekCachedIdentity(
      ownerId,
    );
    const cachedPhone = cachedIdentity?.isStale
      ? null
      : verifiedBackendPhoneNumber(cachedIdentity?.data, ownerId);
    if (cachedPhone) {
      phoneNumberRef.current = cachedPhone;
      setPhoneNumber(cachedPhone);
      setPhoneNumberStatus("verified");
      return cachedPhone;
    }
    if (cachedBackendPhoneIsMissing(ownerId)) {
      phoneNumberRef.current = null;
      setPhoneNumber(null);
      setPhoneNumberStatus("missing");
    }
    // Only a committed app claim can supply a verified account phone.
    if (phoneNumberRef.current) return phoneNumberRef.current;

    const inFlight = verifiedPhoneResolutionRef.current;
    if (inFlight?.userId === ownerId && inFlight.generation === generation && inFlight.lifetime === lifetime) {
      return inFlight.promise;
    }

    // Returning from Messages must not replace an active OTP editor with a
    // loading/error panel. A verified positive claim may still complete it.
    const hasActivePhoneAttempt = () => phoneVerificationOwnerRef.current === currentUser.uid;
    if (!hasActivePhoneAttempt() && phoneNumberStatusRef.current !== "missing") setPhoneNumberStatus("loading");
    const promise = (async () => {
      // A non-forced read can legally return a fresh but phone-incomplete
      // shadow. Contact normalization needs an authoritative region, so this
      // missing-phone path must consult Firebase even when that cache is fresh.
      const identity = await withinAccountSessionValidationBudget(
        refreshPhoneIdentity(currentUser, ownerId),
        Date.now() + PHONE_RECOVERY_REQUEST_BUDGET_MS,
      );
      if (!isCurrent()) return null;
      if (!shouldSkipAmbientIdentityHydrationForAutomation() &&
        (verifiedBackendPhoneNumber(identity, ownerId) || backendPhoneIsMissing(identity, ownerId))) {
        checkedPhoneRecoveryRef.current = { firebaseUid: currentUser.uid, ownerId, generation };
      }

      // A newer claim can publish after this read returns but before the
      // awaiting consumer resumes. Preserve that canonical phone evidence.
      const phoneIdentity = cachedBackendPhoneIdentity(ownerId) ?? identity;
      const backendPhone = verifiedBackendPhoneNumber(phoneIdentity, ownerId);
      if (backendPhone) {
        phoneNumberRef.current = backendPhone;
        setPhoneNumber(backendPhone);
        setPhoneNumberStatus("verified");
      } else if (backendPhoneIsMissing(phoneIdentity, ownerId)) {
        phoneNumberRef.current = null;
        setPhoneNumber(null);
        setPhoneNumberStatus("missing");
      } else if (!phoneNumberRef.current && !hasActivePhoneAttempt()) {
        setPhoneNumberStatus(phoneNumberStatusRef.current === "missing"
          ? "missing" : "unavailable");
      }
      return backendPhone || phoneNumberRef.current;
    })();
    verifiedPhoneResolutionRef.current = {
      userId: ownerId,
      generation,
      lifetime,
      promise,
    };
    try {
      return await promise;
    } catch (error) {
      if (isCurrent() && !phoneNumberRef.current && !hasActivePhoneAttempt()) {
        setPhoneNumberStatus(cachedBackendPhoneIsMissing(ownerId) || phoneNumberStatusRef.current === "missing"
          ? "missing" : "unavailable");
      }
      throw error;
    } finally {
      if (verifiedPhoneResolutionRef.current?.promise === promise) {
        verifiedPhoneResolutionRef.current = null;
      }
    }
  }, [setPhoneNumberStatus]);

  useEffect(() => {
    if (!user || !accountPrincipal) return;
    const expectedUid = user.uid;
    const ownerId = accountPrincipal.ownerId;
    const generation = getAuthSessionGeneration();
    let disposed = false;
    let running = false;
    let retry = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const isCurrent = () => !disposed && userRef.current?.uid === expectedUid &&
      getAuthSessionGeneration() === generation;
    const canReachBackend = () => document.visibilityState === "visible" && isNetworkOnline() &&
      appInteractionCoordinator.getLifecycleSnapshot().state === "active";
    const clearRetry = () => {
      if (retryTimer !== null) globalThis.clearTimeout(retryTimer);
      retryTimer = null;
    };
    const freshIdentity = () => cachedBackendPhoneIdentity(ownerId);
    const needsNegativeRecovery = () => {
      if (shouldSkipAmbientIdentityHydrationForAutomation() || phoneVerificationOwnerRef.current === expectedUid) return false;
      const checked = checkedPhoneRecoveryRef.current;
      return checked?.firebaseUid !== expectedUid || checked.ownerId !== ownerId || checked.generation !== generation;
    };
    const hasFreshPhoneEvidence = () => {
      const identity = freshIdentity();
      return Boolean(verifiedBackendPhoneNumber(identity, ownerId) ||
        (backendPhoneIsMissing(identity, ownerId) && !needsNegativeRecovery()));
    };
    const applyPhoneIdentity = (identity: AccountIdentity | null | undefined) => {
      if (!isCurrent()) return false;
      const verifiedPhone = verifiedBackendPhoneNumber(identity, ownerId);
      if (verifiedPhone) {
        checkedPhoneRecoveryRef.current = { firebaseUid: expectedUid, ownerId, generation };
        phoneNumberRef.current = verifiedPhone;
        setPhoneNumber(verifiedPhone);
        setPhoneNumberStatus("verified");
      } else if (backendPhoneIsMissing(identity, ownerId)) {
        phoneNumberRef.current = null;
        setPhoneNumber(null);
        setPhoneNumberStatus("missing");
      } else return false;
      if (verifiedPhone || !needsNegativeRecovery()) clearRetry();
      return true;
    };
    const recover = async () => {
      if (!isCurrent() || running || !canReachBackend()) return;
      const cached = freshIdentity();
      // A restored negative cache predates this admission. Confirm it once
      // with the current provider; a completed negative or active OTP stays put.
      if (applyPhoneIdentity(cached) &&
        (!backendPhoneIsMissing(cached, ownerId) || !needsNegativeRecovery())) return;
      clearRetry();
      running = true;
      try {
        if (phoneNumberRef.current) {
          // Revalidate the last committed claim while keeping it visible through an outage.
          const identity = await withinAccountSessionValidationBudget(
            refreshPhoneIdentity(user, ownerId),
            Date.now() + PHONE_RECOVERY_REQUEST_BUDGET_MS,
          );
          if (isCurrent() && !shouldSkipAmbientIdentityHydrationForAutomation() &&
            (verifiedBackendPhoneNumber(identity, ownerId) || backendPhoneIsMissing(identity, ownerId))) {
            checkedPhoneRecoveryRef.current = { firebaseUid: expectedUid, ownerId, generation };
          }
          applyPhoneIdentity(freshIdentity() ?? identity);
        } else await resolveVerifiedPhoneNumber();
      } catch { /* Availability stays retryable. */ }
      finally { running = false; }
      if (!isCurrent() || retry >= PHONE_RECOVERY_RETRY_DELAYS_MS.length || hasFreshPhoneEvidence()) return;
      const delay = PHONE_RECOVERY_RETRY_DELAYS_MS[retry++];
      retryTimer = globalThis.setTimeout(() => { retryTimer = null; void recover(); }, delay);
    };
    const wake = () => {
      if (!canReachBackend()) return;
      // A burst of foreground/online signals shares one recovery episode.
      if (running) return;
      clearRetry();
      if (retry >= PHONE_RECOVERY_RETRY_DELAYS_MS.length) retry = 0;
      void recover();
    };
    const cache = CacheService.getInstance();
    const unsubscribe = cache.subscribe((event) => {
      if (!isCurrent() || event.type !== "set" || event.key !== CACHE_KEYS.ACCOUNT_IDENTITY(ownerId)) return;
      applyPhoneIdentity(freshIdentity());
    });
    window.addEventListener("online", wake);
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    const unsubscribeLifecycle = appInteractionCoordinator.subscribeLifecycle(() => {
      if (canReachBackend()) wake();
      else clearRetry();
    });
    const cancelIdle = isGmailStartupRoute() ? runWhenBrowserIsIdle(wake) : null;
    if (!cancelIdle) void recover();
    return () => {
      disposed = true;
      clearRetry();
      cancelIdle?.();
      unsubscribe();
      unsubscribeLifecycle();
      window.removeEventListener("online", wake);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [resolveVerifiedPhoneNumber, setPhoneNumberStatus, user, accountPrincipal]);

  const refreshUser = useCallback(async (): Promise<User | null> => {
    const captured = principalRef.current;
    const generation = getAuthSessionGeneration();
    const current = () => generation === getAuthSessionGeneration()
      && captured?.ownerId === principalRef.current?.ownerId;
    if (Capacitor.isNativePlatform()) {
      const restoreEpoch = nativeRestoreEpochRef.current.begin();
      nativeRestoreSettledRef.current = false;
      try {
        const nativeUser = await AuthService.restoreNativeSession();
        if (!nativeRestoreEpochRef.current.isCurrent(restoreEpoch) || !current()) {
          return userRef.current;
        }
        applyAuthUser(nativeUser, captured);
        return nativeUser;
      } finally {
        if (nativeRestoreEpochRef.current.isCurrent(restoreEpoch)) {
          nativeRestoreSettledRef.current = true;
          setLoading(false);
        }
      }
    }

    const currentUser = auth.currentUser;
    if (currentUser) {
      await currentUser.reload().catch(() => undefined);
    }
    const refreshedUser = auth.currentUser;
    if (!current()) return userRef.current;
    applyAuthUser(refreshedUser, captured);
    setLoading(false);
    return refreshedUser;
  }, [applyAuthUser]);

  /**
   * Ask the backend to validate the currently cached Firebase token before
   * falling back to a forced SDK refresh. This ordering matters: Firebase's
   * client SDK maps a remotely deleted user to the generic
   * `auth/user-token-expired` error, while the backend can distinguish the
   * durable account-deletion tombstone and return AUTH_ACCOUNT_NOT_FOUND.
   */
  const validateAccountSession = useCallback(
    async (candidateUser: User): Promise<AccountSessionValidationResult> => {
      const deadlineMs = Date.now() + ACCOUNT_SESSION_VALIDATION_BUDGET_MS;
      const validationOwner = snapshotValidatedAuthSessionOwner();
      const validationEpisode = snapshotAuthSessionGeneration();
      const validationPrincipal = snapshotValidatedAuthSessionPrincipal();
      let cachedToken: string | null = null;
      const activeResult = (principal: AccountPrincipalBinding): AccountSessionValidationResult => {
        const observed = observedDeletionOwnerRef.current;
        if (observed?.userId === principal.ownerId && principal.firebaseUid === candidateUser.uid &&
            validationEpisode && isValidatedAuthSessionOwnerCurrent(validationEpisode)) {
          clearAccountDeletionActive(principal.ownerId);
          observedDeletionOwnerRef.current = null;
        }
        return { outcome: "active", principal };
      };

      const resolveRegistrationRecovery = async (idToken: string, terminal: AccountSessionValidationResult, confirmedCleanup?: AccountCleanupOperation): Promise<AccountSessionValidationResult> => {
        if (terminal.outcome !== "terminal") return terminal;
        // Captured with the terminal evidence, before a later start fresh can
        // admit this identity's next owner.
        const departingOwner = lastAdmittedOwnerFor(candidateUser.uid) ?? candidateUser.uid;
        const retained = cleanupStatusRef.current;
        const cleanupOperationId = retained?.ownerId === candidateUser.uid ? retained.operation.id : pendingAccountCleanupOperationId(candidateUser.uid);
        const recovery = confirmedCleanup?.state === "complete" && confirmedCleanup.identity_removed
          ? { outcome: "terminal" as const, code: "account_deleted" as const, confirmedCleanup }
          : await resolveAccountLifecycleRecovery(idToken, deadlineMs, terminal, departingOwner, cleanupOperationId);
        if (recovery.outcome === "terminal" && recovery.confirmedCleanup?.identity_removed) {
          try {
            if (!await purgeConfirmedAccountDeviceDeparture(candidateUser.uid, recovery.confirmedCleanup, departingOwner)) {
              return { outcome: "unavailable" };
            }
          } catch { return { outcome: "unavailable" }; }
          return { outcome: "terminal", code: recovery.confirmedCleanup.cloud_cleanup?.state === "pending"
            ? "account_deleted_cloud_pending" : "account_deleted" };
        }
        // Registration replaces the terminal sign-out that would have purged
        // the departed owner's device state, so purge it here instead.
        if (recovery.outcome === "unavailable" && recovery.registration && recovery.departure) {
          const complete = confirmedCleanup ?? recovery.confirmedCleanup;
          if (complete) {
            try { await purgeConfirmedAccountDeviceDeparture(candidateUser.uid, complete); }
            catch { return { outcome: "unavailable" }; }
          }
          const admittedOwner = lastAdmittedOwnerFor(candidateUser.uid);
          if (admittedOwner) purgeDepartedAccountDevice(admittedOwner, recovery.departure);
          else if (!complete) purgeDepartedAccountDevice(departingOwner, recovery.departure);
        }
        return recovery;
      };

      const resolveDeletionInProgress = async (
        idToken: string,
        pendingResponse: Response,
      ): Promise<AccountSessionValidationResult> => {
        if (validationPrincipal?.firebaseUid === candidateUser.uid && validationOwner &&
            isValidatedAuthSessionOwnerCurrent(validationOwner)) {
          observedDeletionOwnerRef.current = validationOwner;
          markAccountDeletionActive(validationOwner.userId);
        }
        try {
          const retained = cleanupStatusRef.current;
          const cleanupOperationId = retained?.ownerId === candidateUser.uid ? retained.operation.id : pendingAccountCleanupOperationId(candidateUser.uid);
          const response = await withinAccountSessionValidationBudget(
            cleanupOperationId
              ? ApiService.getAccountCleanupStatus(idToken, cleanupOperationId)
              : ApiService.getAccountCleanupStatus(idToken),
            deadlineMs,
          );
          if (response.ok && hasJsonResponseContentType(response)) {
            const body = JSON.parse(await readBoundedAccountSessionStatusBody(response, deadlineMs));
            const operation = parseAccountCleanupOperation(body?.operation);
            if (operation?.state === "complete") {
              return resolveRegistrationRecovery(idToken, { outcome: "terminal", code: operation.identity_removed ? "account_deleted" : "account_deletion_identity_retained" }, operation);
            }
            if (operation?.owner_id) rememberPendingAccountDeviceDeparture(candidateUser.uid, operation.owner_id, operation.id);
            if (operation) return { outcome: "unavailable", cleanup: operation };
          }
        } catch {
          // Cleanup continues durably. An unavailable progress read must not
          // erase its retry identity, reopen private content, or replay DELETE.
        }
        const retainedCleanup = cleanupStatusRef.current;
        if (retainedCleanup?.ownerId === candidateUser.uid) {
          return { outcome: "unavailable", cleanup: retainedCleanup.operation };
        }
        try {
          await waitForAccountDeletionReprobe(pendingResponse, deadlineMs);
          const retryResponse = await withinAccountSessionValidationBudget(ApiService.getAccountSessionStatus(idToken), deadlineMs);
          const retryInspection = await inspectAccountSessionStatusResponse(retryResponse, deadlineMs, candidateUser.uid);
          if (retryInspection.outcome === "active") return activeResult(retryInspection.principal);
          if (retryInspection.outcome === "terminal") {
            return retryInspection.code === "account_not_found" || retryInspection.code === "account_deleted"
              ? resolveRegistrationRecovery(idToken, retryInspection) : retryInspection;
          }
        } catch { /* Keep recovery sealed until commit or rollback is observed. */ }
        // An exclusive lifecycle lock is positive evidence of pending work.
        // Preserve identity behind the sealed recovery gate and let its
        // existing backoff observer discover commit or rollback. Signing out
        // here would latch an uncertain notice before the transaction settles.
        return { outcome: "unavailable" };
      };

      try {
        cachedToken = await withinAccountSessionValidationBudget(
          candidateUser.getIdToken(false),
          deadlineMs,
        );
      } catch (error) {
        const code = authSessionInvalidationCodeFromFirebaseError(error);
        if (code) {
          return { outcome: "terminal", code };
        }
      }

      if (cachedToken) {
        try {
          const response = await withinAccountSessionValidationBudget(
            ApiService.getAccountSessionStatus(cachedToken),
            deadlineMs,
          );
          const inspection = await inspectAccountSessionStatusResponse(
            response,
            deadlineMs,
            candidateUser.uid,
          );
          if (inspection.outcome === "active") return activeResult(inspection.principal);
          if (inspection.outcome === "terminal") {
            return inspection.code === "account_not_found" || inspection.code === "account_deleted"
              ? resolveRegistrationRecovery(cachedToken, inspection) : inspection;
          }
          if (inspection.outcome === "deletion_in_progress") {
            return resolveDeletionInProgress(cachedToken, inspection.response);
          }
          if (inspection.outcome === "credential_rejected") {
            // A cached token can be stale for benign reasons. Revalidate it
            // through Firebase, then ask the backend once more before making a
            // terminal decision.
          } else {
            // Retrying the same unavailable endpoint with a fresh token cannot
            // establish account liveness and doubles load during an outage. Keep
            // the privacy gate closed and let the bounded recovery loop retry.
            return { outcome: "unavailable" };
          }
        } catch {
          // A transport/backend outage is not evidence of deletion, and a
          // Firebase refresh is not a substitute for the deletion tombstone
          // contract. Preserve identity while keeping protected UI sealed.
          return { outcome: "unavailable" };
        }
      }

      try {
        // Refresh through the exact identity being validated. Native and web
        // Firebase persistence can briefly disagree during restoration; using
        // the global auth singleton here could otherwise validate candidate B
        // with a stale token belonging to account A.
        const refreshedToken = await withinAccountSessionValidationBudget(
          candidateUser.getIdToken(true),
          deadlineMs,
        );
        if (refreshedToken) {
          try {
            const response = await withinAccountSessionValidationBudget(
              ApiService.getAccountSessionStatus(refreshedToken),
              deadlineMs,
            );
            const inspection = await inspectAccountSessionStatusResponse(
              response,
              deadlineMs,
              candidateUser.uid,
            );
            if (inspection.outcome === "active") return activeResult(inspection.principal);
            if (inspection.outcome === "terminal") {
              return inspection.code === "account_not_found" || inspection.code === "account_deleted"
                ? resolveRegistrationRecovery(refreshedToken, inspection) : inspection;
            }
            if (inspection.outcome === "deletion_in_progress") {
              return resolveDeletionInProgress(refreshedToken, inspection.response);
            }
            if (inspection.outcome === "credential_rejected") {
              return { outcome: "terminal", code: "session_invalid" };
            }
            return { outcome: "unavailable" };
          } catch {
            return { outcome: "unavailable" };
          }
        }
      } catch (error) {
        const code = authSessionInvalidationCodeFromFirebaseError(error);
        if (code) {
          return { outcome: "terminal", code };
        }
        return { outcome: "unavailable" };
      }

      // An untyped empty result is deliberately non-terminal. Native bridges
      // reject forced-empty results with a typed invalid-session code; keeping
      // this fallback conservative prevents a transient SDK-settlement gap
      // from being misreported as account deletion.
      return { outcome: "unavailable" };
    },
    [],
  );

  /**
   * Core Auth Check Logic
   * Handles both Native Restoration and Web Firebase auth
   *
   * IMPORTANT: This function MUST call setLoading(false) in ALL code paths
   * to prevent VaultLockGuard from getting stuck.
   */
  const checkAuth = useCallback(async () => {
    // Native lifecycle callbacks can arrive while an Apple credential is
    // settling or while sign-out is clearing the native keychain. Neither
    // window may start an independent restore that can republish stale state.
    if (
      signOutPromiseRef.current ||
      activePostAuthSettlementRef.current !== null
    ) {
      return;
    }

    // 1. Native Session Restoration
    if (Capacitor.isNativePlatform()) {
      const restoreEpoch = nativeRestoreEpochRef.current.begin();
      nativeRestoreSettledRef.current = false;
      let terminalInvalidationDispatched = false;
      try {
        // Native bridges can lose a callback during restoration. Bound the
        // complete read; a late result must never publish into this attempt.
        const nativeUser = await withinAccountSessionValidationBudget(
          AuthService.restoreNativeSession(),
          Date.now() + ACCOUNT_SESSION_VALIDATION_BUDGET_MS,
        );

        if (!nativeRestoreEpochRef.current.isCurrent(restoreEpoch)) {
          return;
        }

        if (nativeUser) {
          console.log("🍎 [AuthProvider] Native session restored");
          if (userRef.current?.uid !== nativeUser.uid) applyAuthUser(nativeUser, null);
          const owner = snapshotValidatedAuthSessionOwner();
          const episode = getAuthSessionGeneration();
          const validation = await validateAccountSession(nativeUser);
          if (!nativeRestoreEpochRef.current.isCurrent(restoreEpoch)
              || episode !== getAuthSessionGeneration()) {
            return;
          }
          if (validation.outcome === "terminal") {
            terminalInvalidationDispatched = true;
            dispatchAuthSessionInvalidated({
              code: validation.code,
              path: "native_restore",
              userId: owner?.userId ?? nativeUser.uid,
              ...(episode !== null ? { generation: episode } : {}),
            });
            return;
          }
          retainCleanupStatus(nativeUser.uid, validation);
          if (validation.outcome === "unavailable") {
            if (!validation.cleanup && !validation.registration) {
              console.warn("🍎 [AuthProvider] Native session validation unavailable");
            }
            setSessionVerificationRequired(true);
          } else {
            setSessionVerificationRequired(false);
          }
          applyAuthUser(nativeUser, validation.outcome === "active" ? validation.principal : null);
        } else {
          console.log("🍎 [AuthProvider] No native session found");
          setSessionVerificationRequired(false);
          applyAuthUser(null, null);
        }
      } catch (_error) {
        if (!nativeRestoreEpochRef.current.isCurrent(restoreEpoch)) {
          return;
        }
        const code = authSessionInvalidationCodeFromFirebaseError(_error);
        const invalidatedUserId = authInvalidationUserIdFromError(_error);
        if (code && invalidatedUserId) {
          terminalInvalidationDispatched = true;
          dispatchAuthSessionInvalidated({
            code,
            path: "native_restore",
            userId: invalidatedUserId,
          });
          return;
        }
        console.warn("🍎 [AuthProvider] Native restore error");
        // A failed read is not proof of sign-out. Keep any known owner hidden
        // behind recovery, including when cold launch has not read a UID yet.
        setSessionVerificationRequired(true);
      } finally {
        if (!nativeRestoreEpochRef.current.isCurrent(restoreEpoch)) {
          return;
        }
        nativeRestoreSettledRef.current = true;
        // ✅ CRITICAL: Always set loading to false after native check
        // This ensures VaultLockGuard can proceed (to login or vault unlock)
        if (!terminalInvalidationDispatched && !activeSessionValidationPromiseRef.current) {
          setLoading(false);
        }
      }
      return; // Exit early for native - don't wait for onAuthStateChanged
    }

    // Web restoration is owned by onAuthStateChanged below. Its watchdog is
    // scoped to that initial observer subscription so it can never release a
    // later explicit-verification or sign-out loading gate.
  }, [applyAuthUser, validateAccountSession, retainCleanupStatus]);

  // Keep ref in sync with state
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  // Sign out
  const signOut = useCallback(
    async (options?: {
      redirectTo?: string;
      skipFcmCleanup?: boolean;
      expectedUserId?: string;
    }): Promise<void> => {
      const initiatingPrincipal = principalRef.current;
      const initiatingUser = userRef.current;
      const initiatingSdkUser = !IS_NATIVE ? AuthService.getCurrentUser() : null;
      const expectedUserId = String(options?.expectedUserId || initiatingPrincipal?.ownerId || initiatingUser?.uid || "").trim() || null;
      if (initiatingPrincipal && expectedUserId !== initiatingPrincipal.ownerId) return;
      const expectedFirebaseUid = initiatingPrincipal?.firebaseUid ?? initiatingUser?.uid ?? expectedUserId;
      const stillOwnsExpectedSession = (): boolean => {
        if (!expectedUserId) return true;

        const publishedOwner = principalRef.current;
        if (publishedOwner && publishedOwner.ownerId !== expectedUserId) return false;
        const publishedUserId = userRef.current?.uid ?? null;
        if (publishedUserId && publishedUserId !== expectedFirebaseUid) return false;

        // The Firebase JS identity changes before our validated React identity is
        // published. Treat that as an ownership loss on web, but do not consult
        // it on native where the native bridge is the publication authority.
        if (!IS_NATIVE) {
          const firebaseUserId = AuthService.getCurrentUser()?.uid ?? null;
          if (firebaseUserId && firebaseUserId !== expectedFirebaseUid) return false;
          if (initiatingSdkUser && AuthService.getCurrentUser() && AuthService.getCurrentUser() !== initiatingSdkUser) return false;
        }
        return true;
      };

      // Check identity ownership before joining an existing operation. A stale
      // account-A deletion callback must never hitch a ride on, or interfere
      // with, a sign-out that belongs to account B.
      if (!stillOwnsExpectedSession()) return;
      if (
        expectedUserId &&
        completedScopedSignOutUserIdRef.current === expectedUserId
      ) {
        return;
      }
      if (signOutPromiseRef.current) {
        return signOutPromiseRef.current;
      }

      let terminalNavigationCommitted = false;
      const operation = (async () => {
        // A restore or post-auth settlement that began before sign-out must
        // never repopulate auth state. Keep the sign-out barrier active through
        // the terminal navigation below.
        nativeRestoreEpochRef.current.invalidate();
        nativeRestoreSettledRef.current = true;
        postAuthSettlementEpochRef.current += 1;
        signOutEpochRef.current += 1;
        activePostAuthSettlementRef.current = null;
        pendingFreshLoginNewChatUidRef.current = null;
        const currentUser = userRef.current;
        // A terminal native cold-restore event is dispatched before the restored
        // user is published. Retain that exact UID in the invalidation latch so
        // its local vault/cache state is still destroyed during sign-out.
        // A withdrawn start-fresh owner is still this identity's departing owner.
        const currentUid =
          initiatingPrincipal?.ownerId ?? lastAdmittedOwnerFor(currentUser?.uid) ?? currentUser?.uid ??
          terminalInvalidationLatchRef.current?.invalidatedUserId ??
          null;
        const redirectTo = options?.redirectTo || ROUTES.HOME;
        let ownsExpectedSession = true;
        setLoading(true);
        signingOutUserIdRef.current = expectedFirebaseUid;
        // Withdraw the published owner immediately. Vault and realtime
        // consumers must tear down while optional notification cleanup waits.
        applyAuthUser(null, null);

        try {
          // Preserve notification cleanup before credential invalidation, with
          // a short budget instead of the general network-request timeout.
          if (currentUser && currentUid && !options?.skipFcmCleanup) {
            await settleSignOutNotifications(currentUser, currentUid);
          }

          // Clear the server-owned httpOnly session independently from the
          // native/JS Firebase credentials. Logout must not leave a valid web
          // session cookie behind merely because one auth transport failed.
          // Mail/FCM cleanup above can yield long enough for another tab to sign
          // into a different account. Re-check immediately before touching the
          // global Firebase identity or the shared web session cookie.
          ownsExpectedSession = stillOwnsExpectedSession();
          if (!ownsExpectedSession) return;

          // signOut keys local notification cleanup by the application owner.
          const cleanupTasks: Promise<unknown>[] = [AuthService.signOut(currentUid ?? expectedFirebaseUid)];
          // The httpOnly session cookie exists only on the web/Next.js origin.
          // Native static builds authenticate directly against the backend, where
          // `/api/auth/session` is intentionally not a route.
          if (!IS_NATIVE) {
            cleanupTasks.push(ApiService.deleteSession());
          }
          const cleanupResults = await Promise.allSettled(cleanupTasks);
          for (const result of cleanupResults) {
            if (result.status === "rejected") {
              console.error("Sign out cleanup error", result.reason);
            }
          }
        } finally {
          if (ownsExpectedSession) {
            ownsExpectedSession = stillOwnsExpectedSession();
          }
          CacheSyncService.onAuthSignedOut(currentUid);
          useOneConversationSession.getState().clearSession();
          if (currentUid) {
            await UserLocalStateService.clearForUser(currentUid);
          }

          if (!ownsExpectedSession) {
            // The newer identity owns all global state and navigation. Its auth
            // observer also owns the loading gate until validation completes.
            const replacementUserId =
              userRef.current?.uid ??
              (!IS_NATIVE ? AuthService.getCurrentUser()?.uid : null) ??
              null;
            if (
              expectedUserId &&
              terminalInvalidationLatchRef.current?.invalidatedUserId ===
                expectedUserId &&
              replacementUserId &&
              replacementUserId !== expectedUserId
            ) {
              terminalInvalidationLatchRef.current = null;
            }
            if (
              userRef.current?.uid &&
              userRef.current.uid !== expectedUserId &&
              !webAuthObserverPendingRef.current
            ) {
              setLoading(false);
            }
            return;
          }

          userRef.current = null;
          applyAuthUser(null, null);
          setPhoneVerificationAttempt(null);

          // Reset landing/onboarding entry markers so sign-out returns to Intro on "/".
          await OnboardingLocalService.clearMarketingSeen();
          await OnboardingLocalService.markForceIntroOnce();
          setOnboardingRequiredCookie(false);
          setOnboardingFlowActiveCookie(false);

          // DEFENSIVE CLEANUP: Remove any legacy vault_key from storage
          // Vault key should be managed by VaultContext (memory-only)
          removeLocalItem("vault_key");
          removeLocalItem("user_id");
          clearSessionStorage();

          if (expectedUserId) {
            completedScopedSignOutUserIdRef.current = expectedUserId;
          }

          // End the authenticated document on web as well as native. Profile
          // sheets, cached router state and old stream callbacks cannot retain
          // the previous screen and require a manual refresh to leave it.
          // Keep the loading gate held until the document unloads: releasing
          // it lets route guards issue a competing client-side /login replace
          // that cancels this navigation and strands the page on a loader.
          terminalNavigationCommitted = true;
          replaceWindowLocation(redirectTo);
        }
      })();

      signOutPromiseRef.current = operation;
      try {
        await operation;
      } finally {
        if (
          signOutPromiseRef.current === operation &&
          (!IS_NATIVE || !terminalNavigationCommitted)
        ) {
          signOutPromiseRef.current = null;
          signingOutUserIdRef.current = null;
        }
      }
    },
    [applyAuthUser],
  );

  /**
   * Revalidate an already-published identity only after an explicit recovery
   * signal. Routine focus, visibility, and native resume events intentionally do
   * not call this: the vault is memory-only and an already-unlocked screen must
   * remain stable until an authoritative auth failure or an explicit retry.
   */
  const validateActiveSession = useCallback(
    (options?: { force?: boolean }): Promise<void> => {
      const force = options?.force === true;
      const predecessor = activeSessionValidationPromiseRef.current;

      // At most one validation runs and one waits, however often Refresh is pressed. The waiting one has
      // read nothing yet, so joining it loses nothing, but only in its own sign-in (settlement) epoch.
      if (predecessor && (!force || queuedSessionValidationRef.current?.operation === predecessor
          && queuedSessionValidationRef.current.epoch === postAuthSettlementEpochRef.current)) {
        if (force) traceSession("validation_joined");
        return predecessor;
      }

      if (
        !predecessor &&
        (!userRef.current ||
          signOutPromiseRef.current ||
          terminalInvalidationLatchRef.current ||
          activePostAuthSettlementRef.current !== null)
      ) {
        return Promise.resolve();
      }

      if (userRef.current && !authGateRef.current.sessionVerificationRequired) {
        // Seal an admitted screen once. Subsequent probes keep the existing
        // recovery surface mounted instead of restarting global boot on each
        // retry. Its verification gate still hides every protected surface.
        setLoading(true);
      }

      const settlementEpoch = postAuthSettlementEpochRef.current;
      let operation!: Promise<void>;
      const runValidation = async () => {
        if (queuedSessionValidationRef.current?.operation === operation) queuedSessionValidationRef.current = null;
        // Resolve the identity after the predecessor settles so an auth switch
        // can never make this queued operation validate a stale User object.
        const currentUser = userRef.current;
        if (
          !currentUser ||
          signOutPromiseRef.current ||
          terminalInvalidationLatchRef.current ||
          activePostAuthSettlementRef.current !== null
        ) {
          return;
        }

        const expectedUid = currentUser.uid;
        const owner = snapshotValidatedAuthSessionOwner();
        const episode = getAuthSessionGeneration();

        const started = performance.now();
        const validation = await validateAccountSession(currentUser);
        traceSession("validation_completed", { forced: force, outcome: validation.outcome, duration_ms: Math.round(performance.now() - started),
          registration: validation.outcome === "unavailable" ? validation.registration?.state ?? null : null,
          stale: settlementEpoch !== postAuthSettlementEpochRef.current || episode !== getAuthSessionGeneration() });
        const firebaseUserId = !IS_NATIVE
          ? (AuthService.getCurrentUser()?.uid ?? null)
          : null;
        if (
          settlementEpoch !== postAuthSettlementEpochRef.current ||
          episode !== getAuthSessionGeneration() ||
          userRef.current?.uid !== expectedUid ||
          (firebaseUserId != null && firebaseUserId !== expectedUid) ||
          activePostAuthSettlementRef.current !== null
        ) {
          return;
        }
        if (validation.outcome === "terminal") {
          if (
            !signOutPromiseRef.current &&
            !terminalInvalidationLatchRef.current
          ) {
            dispatchAuthSessionInvalidated({
              code: validation.code,
              path: "explicit_verification",
              userId: owner?.userId ?? expectedUid,
              ...(episode !== null ? { generation: episode } : {}),
            });
          }
          return;
        }
        retainCleanupStatus(expectedUid, validation);
        if (validation.outcome === "unavailable") {
          // Cleanup or registration evidence is a definite, durable answer, not an outage.
          if (!validation.cleanup && !validation.registration) {
            console.warn(
              "🔒 [AuthProvider] Session validation unavailable; preserving session",
            );
          }
          if (validation.registration || validation.cleanup) applyAuthUser(currentUser, null);
          setSessionVerificationRequired(true);
        } else {
          applyAuthUser(currentUser, validation.principal);
          setSessionVerificationRequired(false);
        }
        if (signOutPromiseRef.current || terminalInvalidationLatchRef.current) {
          return;
        }
        // A newer forced validation owns the loading gate. Its predecessor must
        // not expose cached Vault UI between the two operations.
        if (activeSessionValidationPromiseRef.current === operation) {
          if (!webAuthObserverPendingRef.current) setLoading(false);
        }
      };

      const predecessorSettled = predecessor
        ? predecessor.catch(() => undefined)
        : Promise.resolve();
      operation = predecessorSettled.then(runValidation);
      activeSessionValidationPromiseRef.current = operation;
      if (predecessor) queuedSessionValidationRef.current = { operation, epoch: settlementEpoch };

      const clearCompletedOperation = () => {
        if (activeSessionValidationPromiseRef.current !== operation) return;
        activeSessionValidationPromiseRef.current = null;
        if (
          !signOutPromiseRef.current &&
          !terminalInvalidationLatchRef.current &&
          activePostAuthSettlementRef.current === null &&
          settlementEpoch === postAuthSettlementEpochRef.current &&
          !webAuthObserverPendingRef.current
        ) {
          // Also releases a gate when the serialized task safely became a no-op
          // (for example, the identity disappeared through another observer).
          setLoading(false);
        }
      };
      void operation.then(clearCompletedOperation, clearCompletedOperation);
      return operation;
    },
    [validateAccountSession, retainCleanupStatus, applyAuthUser],
  );

  const retrySessionVerification = useCallback(async () => {
    if (IS_NATIVE && !userRef.current) {
      if (!nativeRestoreSettledRef.current) return;
      setLoading(true);
      await checkAuth();
      return;
    }
    await validateActiveSession({ force: true });
  }, [checkAuth, validateActiveSession]);

  // Restart the poller only when its plan changes, not on every identical re-read.
  const ownRecovery = registrationStatus && registrationStatus.identityUid === user?.uid ? registrationStatus.recovery : null;
  const ownRecoveryRef = useRef(ownRecovery);
  ownRecoveryRef.current = ownRecovery;
  const recoveryPhase = recoveryPollPhase(ownRecovery);
  useEffect(() => {
    if (!sessionVerificationRequired || (!user?.uid && !IS_NATIVE)
        || ownRecoveryRef.current && !registrationAdvancesAlone(ownRecoveryRef.current)) return;

    let cancelled = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleRetry = () => {
      const delay = nextRecoveryCheckDelay(attempt, cleanupStatusRef.current?.operation, ownRecoveryRef.current, Date.now());
      retryTimer = globalThis.setTimeout(() => {
        retryTimer = null;
        if (cancelled) return;

        const canReachBackend =
          document.visibilityState === "visible" && isNetworkOnline();
        if (!canReachBackend) {
          scheduleRetry(); // Hidden or offline ticks re-arm without counting as checks.
          return;
        }

        void retrySessionVerification().finally(() => {
          if (cancelled || !authGateRef.current.sessionVerificationRequired) {
            return;
          }
          attempt += 1;
          scheduleRetry();
        });
      }, delay);
    };

    // Availability failures stay fail-closed, but no longer require a customer
    // to repeatedly press Try again after a transient backend/proxy incident.
    scheduleRetry();
    return () => {
      cancelled = true;
      if (retryTimer !== null) globalThis.clearTimeout(retryTimer);
    };
  }, [sessionVerificationRequired, user?.uid, retrySessionVerification, recoveryPhase]);

  useEffect(() => {
    const handleAuthInvalidated = (event: Event) => {
      const customEvent = event as CustomEvent<AuthSessionInvalidationDetail>;
      let eventUserId = String(customEvent.detail?.userId || "").trim();
      const principal = principalRef.current;
      if (customEvent.detail?.generation !== undefined && customEvent.detail.generation !== getAuthSessionGeneration()) return;
      // A legacy raw-UID event cannot acquire a replacement owner's authority.
      // Current transport events carry their captured browser episode.
      if (principal && principal.accountGeneration > 0 && eventUserId !== principal.ownerId) {
        if (eventUserId !== principal.firebaseUid || customEvent.detail?.generation === undefined) return;
        eventUserId = principal.ownerId;
      }
      const publishedUserId = principal?.ownerId ?? userRef.current?.uid ?? null;
      const firebaseUserId = !IS_NATIVE
        ? (AuthService.getCurrentUser()?.uid ?? null)
        : null;
      const currentUserId = publishedUserId ?? firebaseUserId;
      const isCurrentNativeRestore =
        customEvent.detail?.path === "native_restore" &&
        Boolean(eventUserId) &&
        currentUserId === null;
      if (
        (eventUserId &&
          eventUserId !== currentUserId &&
          !isCurrentNativeRestore) ||
        (eventUserId && firebaseUserId && (principal ? principal.firebaseUid !== firebaseUserId : eventUserId !== firebaseUserId)) ||
        (!eventUserId && !currentUserId)
      ) {
        return;
      }

      const code = isAuthSessionInvalidationCode(customEvent.detail?.code)
        ? customEvent.detail.code
        : "session_invalid";
      console.warn("🔒 [AuthProvider] Auth session invalidated:", code);
      const invalidatedUserId = eventUserId || currentUserId;
      // Also on sibling tabs and other devices. This runs before the
      // duplicate-signal latch so a later deletion signal is not lost behind an
      // earlier session_invalid teardown. Deletion settles after a 202 handoff,
      // so delete-account.ts's own terminal purge never runs.
      if (invalidatedUserId) purgeDepartedAccountDevice(invalidatedUserId, code);
      if (
        terminalInvalidationLatchRef.current ||
        authRecoveryInFlightRef.current
      ) {
        return;
      }
      terminalInvalidationLatchRef.current = {
        invalidatedUserId: eventUserId || currentUserId,
        firebaseUid: principal?.firebaseUid ?? userRef.current?.uid ?? firebaseUserId ?? (eventUserId || null),
        observedAnonymous: currentUserId === null,
      };

      const completeInvalidation = async () => {
        authRecoveryInFlightRef.current = true;
        try {
          await signOut({
            redirectTo: buildLoginRouteWithAuthSessionNotice(code),
            expectedUserId: eventUserId || currentUserId || undefined,
            // The backend account/session is already invalid, so authenticated
            // FCM cleanup cannot succeed and must not delay this security exit.
            skipFcmCleanup: true,
          });
        } finally {
          authRecoveryInFlightRef.current = false;
        }
      };

      void completeInvalidation();
    };

    const handleSiblingTabInvalidation = (event: StorageEvent) => {
      const detail = authSessionInvalidationFromSiblingTabStorageEvent(event);
      if (!detail) return;
      dispatchAuthSessionInvalidated(detail);
    };

    window.addEventListener(
      AUTH_SESSION_INVALIDATED_EVENT,
      handleAuthInvalidated,
    );
    window.addEventListener("storage", handleSiblingTabInvalidation);
    return () => {
      window.removeEventListener(
        AUTH_SESSION_INVALIDATED_EVENT,
        handleAuthInvalidated,
      );
      window.removeEventListener("storage", handleSiblingTabInvalidation);
    };
  }, [signOut]);

  useEffect(() => {
    const requireVerification = (event: Event) => {
      const detail = (event as CustomEvent<AuthSessionVerificationRequiredDetail>).detail;
      const owner = snapshotValidatedAuthSessionOwner();
      if (!detail || !owner || detail.userId !== owner.userId ||
          detail.generation !== owner.generation || detail.userId !== principalRef.current?.ownerId) return;
      if (detail.reason === "account_deletion_in_progress" || detail.reason === "AUTH_ACCOUNT_DELETION_IN_PROGRESS") {
        observedDeletionOwnerRef.current = owner;
      }
      setSessionVerificationRequired(true);
      // Parallel protected requests can all report the same transport outage.
      // One current account check owns recovery for that identity generation.
      if (!activeSessionValidationPromiseRef.current) {
        void validateActiveSession({ force: true });
      }
    };
    window.addEventListener(AUTH_SESSION_VERIFICATION_REQUIRED_EVENT, requireVerification);
    return () => window.removeEventListener(AUTH_SESSION_VERIFICATION_REQUIRED_EVENT, requireVerification);
  }, [validateActiveSession]);

  // Initialize only after the terminal invalidation listener above exists.
  // This ordering guarantees a deleted account found during native cold
  // restoration cannot leave the auth loading gate stuck or reveal stale UI.
  useEffect(() => {
    let mounted = true;
    let webAuthRevision = 0;
    let initialWebAuthWatchdog: ReturnType<typeof setTimeout> | null = null;

    const markInitialWebAuthObserverReceived = () => {
      if (initialWebAuthWatchdog !== null) {
        globalThis.clearTimeout(initialWebAuthWatchdog);
        initialWebAuthWatchdog = null;
      }
    };

    let privacySequence = 0;
    let privacyReadFailures = 0;
    let privacyRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let foregroundRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let foregroundRetriesLeft = 0;
    let removePrivacyListener: (() => Promise<void>) | null = null;
    let privacyListenerConnecting = false;

    const schedulePrivacyRead = () => {
      if (!mounted || privacyRetryTimer !== null || privacyReadFailures >= 3) return;
      privacyRetryTimer = setTimeout(() => {
        privacyRetryTimer = null;
        connectNativePrivacyListener();
        void settleNativePrivacyProtectedSession();
      }, 500);
    };

    const scheduleForegroundRead = () => {
      if (!mounted || foregroundRetryTimer !== null || foregroundRetriesLeft <= 0 ||
          document.visibilityState !== "visible") return;
      foregroundRetriesLeft -= 1;
      foregroundRetryTimer = setTimeout(() => {
        foregroundRetryTimer = null;
        if (!mounted || document.visibilityState !== "visible") return;
        if (!nativeRestoreSettledRef.current) {
          scheduleForegroundRead();
          return;
        }
        void settleNativePrivacyProtectedSession();
      }, 250);
    };

    const settleNativePrivacyProtectedSession = async (
      deliveredState?: NativeSessionPrivacyState,
    ) => {
      const sequence = ++privacySequence;
      let privacyState: NativeSessionPrivacyState;
      try {
        privacyState = deliveredState ?? await withinAccountSessionValidationBudget(
          getNativeSessionPrivacyState(),
          Date.now() + NATIVE_SESSION_PRIVACY_READ_BUDGET_MS,
        );
      } catch {
        if (!mounted || sequence !== privacySequence) return;
        privacyReadFailures += 1;
        // Unknown bridge state is never evidence that an existing cover is gone.
        // Restore identity within its own budget, then render the existing safe
        // recovery gate while native retry/restart controls remain available.
        if (!nativeRestoreSettledRef.current) await checkAuth();
        if (!mounted || sequence !== privacySequence) return;
        setSessionVerificationRequired(true);
        if (!signOutPromiseRef.current && !terminalInvalidationLatchRef.current &&
            activePostAuthSettlementRef.current === null) setLoading(false);
        schedulePrivacyRead();
        return;
      }
      if (!mounted || sequence !== privacySequence) return;
      nativePrivacyLatestRef.current = privacyState;
      if (!privacyState.appIsActive) {
        setNativePrivacyReady(null);
        if (foregroundRetriesLeft > 0) scheduleForegroundRead();
        return;
      }
      // Cold native restoration still owns the initial auth decision. Once the
      // identity is published, resuming the app only acknowledges the native
      // privacy cover; it does not perform another account/session request or
      // toggle the React auth gate.
      const readBeforeRestore = !nativeRestoreSettledRef.current;
      if (readBeforeRestore) await checkAuth();
      if (!mounted || sequence !== privacySequence) return;
      // A foreground transition during restoration can supersede the state
      // read before restoration. Let its pending catch-up read the fresh state.
      if (readBeforeRestore && foregroundRetriesLeft > 0) {
        scheduleForegroundRead();
        return;
      }
      foregroundRetriesLeft = 0;
      if (foregroundRetryTimer !== null) {
        clearTimeout(foregroundRetryTimer);
        foregroundRetryTimer = null;
      }
      if (mounted && nativePrivacyLatestRef.current?.generation === privacyState.generation &&
          nativePrivacyLatestRef.current.appIsActive && privacyState.shielded &&
          !terminalInvalidationLatchRef.current && !signOutPromiseRef.current) {
        setNativePrivacyReady({ ...privacyState });
      }
    };

    nativePrivacyReconcileRef.current = () => {
      privacyReadFailures += 1;
      schedulePrivacyRead();
    };
    const connectNativePrivacyListener = () => {
      if (!IS_NATIVE || !mounted || removePrivacyListener || privacyListenerConnecting) return;
      privacyListenerConnecting = true;
      // Separate from pause/resume: this event also covers inactive-only cycles,
      // and arrives only after native didBecomeActive can accept an ack.
      void subscribeNativeSessionPrivacy((event) => {
        privacyReadFailures = 0;
        void settleNativePrivacyProtectedSession(event);
      }).then((handle) => {
        if (!mounted) { void handle.remove(); return; }
        removePrivacyListener = () => handle.remove();
        // Catch up with a transition that happened before subscription.
        void settleNativePrivacyProtectedSession();
      }).catch(() => {
        privacyReadFailures += 1;
        schedulePrivacyRead();
      }).finally(() => {
        privacyListenerConnecting = false;
      });
    };
    connectNativePrivacyListener();

    // WebKit can drop a native listener delivery across suspension. A foreground
    // signal only re-reads native state; the exact-generation native ack still
    // owns uncovering, and initial identity restoration stays single-owner.
    const catchUpNativePrivacyAfterForeground = () => {
      if (!IS_NATIVE || document.visibilityState !== "visible") return;
      foregroundRetriesLeft = 20;
      if (!nativeRestoreSettledRef.current) {
        scheduleForegroundRead();
        return;
      }
      void settleNativePrivacyProtectedSession();
    };
    if (IS_NATIVE) {
      document.addEventListener("visibilitychange", catchUpNativePrivacyAfterForeground);
      window.addEventListener("focus", catchUpNativePrivacyAfterForeground);
    }

    if (!IS_NATIVE) {
      initialWebAuthWatchdog = globalThis.setTimeout(() => {
        initialWebAuthWatchdog = null;
        if (!mounted || webAuthRevision !== 0) return;
        console.warn(
          "⚠️ [AuthProvider] Initial auth observer timed out - forcing loading=false",
        );
        setLoading(false);
      }, WEB_AUTH_OBSERVER_WATCHDOG_MS);
    }

    if (IS_NATIVE) {
      void settleNativePrivacyProtectedSession();
    } else {
      void checkAuth();
    }

    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      if (!mounted) return;
      markInitialWebAuthObserverReceived();

      // Native identity has one publication authority: checkAuth/refreshUser
      // for restoration and the explicit post-auth settlement for sign-in.
      if (IS_NATIVE) {
        if (!firebaseUser && !nativeRestoreSettledRef.current) {
          console.log(
            "🍎 [AuthContext] Ignoring Firebase Null State While Native Restore Is Pending",
          );
        } else {
          console.log(
            "🍎 [AuthContext] Ignoring Firebase JS State (Native Mode)",
          );
        }
        return;
      }

      if (activePostAuthSettlementRef.current !== null) {
        if (firebaseUser === userRef.current) return;
        // A real SDK sign-out/switch retires an in-flight interactive admission.
        postAuthSettlementEpochRef.current += 1;
        activePostAuthSettlementRef.current = null;
        pendingFreshLoginNewChatUidRef.current = null;
        webAuthObserverPendingRef.current = false;
      }
      const revision = ++webAuthRevision;
      const settlementEpoch = postAuthSettlementEpochRef.current;
      const authEpoch = signOutEpochRef.current;
      if (firebaseUser && firebaseUser.uid === signingOutUserIdRef.current) return;
      if (!firebaseUser) {
        webAuthObserverPendingRef.current = false;
        applyAuthUser(null, null);
        if (
          !signOutPromiseRef.current &&
          !terminalInvalidationLatchRef.current
        ) {
          setLoading(false);
        }
        return;
      }

      // Re-emissions for an already-admitted user preserve the in-memory vault
      // principal across transient wake/network hiccups while keeping explicit
      // session-loading and deletion-in-progress fences intact.
      const sameAdmittedOwner = Boolean(
        principalRef.current?.firebaseUid === firebaseUser.uid &&
          userRef.current?.uid === firebaseUser.uid,
      );
      webAuthObserverPendingRef.current = true;
      setLoading(true);
      if (userRef.current?.uid !== firebaseUser.uid) applyAuthUser(firebaseUser, null);
      const owner = snapshotValidatedAuthSessionOwner();
      const episode = getAuthSessionGeneration();
      void validateAccountSession(firebaseUser).then(
        (validation) => {
          if (!mounted || revision !== webAuthRevision ||
              authEpoch !== signOutEpochRef.current ||
              settlementEpoch !== postAuthSettlementEpochRef.current) {
            return;
          }
          if (episode !== getAuthSessionGeneration()) {
            webAuthObserverPendingRef.current = false;
            if (!activeSessionValidationPromiseRef.current && !signOutPromiseRef.current
                && !terminalInvalidationLatchRef.current) setLoading(false);
            return;
          }
          if (validation.outcome === "terminal") {
            webAuthObserverPendingRef.current = false;
            dispatchAuthSessionInvalidated({
              code: validation.code,
              path: "web_restore",
              userId: owner?.userId ?? firebaseUser.uid,
              ...(episode !== null ? { generation: episode } : {}),
            });
            return;
          }
          retainCleanupStatus(firebaseUser.uid, validation);
          if (validation.outcome === "unavailable") {
            const expectedOwnerId = owner?.userId ?? firebaseUser.uid;
            const authoritativeUnavailable = Boolean(
              validation.registration ||
                validation.cleanup ||
                validation.departure ||
                validation.confirmedCleanup ||
                observedDeletionOwnerRef.current?.userId === expectedOwnerId,
            );
            if (authoritativeUnavailable) {
              setSessionVerificationRequired(true);
              applyAuthUser(firebaseUser, null);
            } else if (sameAdmittedOwner && principalRef.current?.firebaseUid === firebaseUser.uid) {
              applyAuthUser(firebaseUser, principalRef.current);
            } else {
              setSessionVerificationRequired(true);
              applyAuthUser(firebaseUser, null);
            }
          } else {
            setSessionVerificationRequired(false);
            applyAuthUser(firebaseUser, validation.principal);
          }
          webAuthObserverPendingRef.current = false;
          if (
            !signOutPromiseRef.current &&
            !terminalInvalidationLatchRef.current
          ) {
            setLoading(false);
          }
        },
        () => {
          if (!mounted || revision !== webAuthRevision ||
              authEpoch !== signOutEpochRef.current ||
              settlementEpoch !== postAuthSettlementEpochRef.current) return;
          if (episode !== getAuthSessionGeneration()) {
            webAuthObserverPendingRef.current = false;
            if (!activeSessionValidationPromiseRef.current && !signOutPromiseRef.current
                && !terminalInvalidationLatchRef.current) setLoading(false);
            return;
          }
          // The validator is intentionally fail-soft for untyped availability
          // errors. Preserve an already-admitted principal across wake blips.
          if (sameAdmittedOwner && principalRef.current?.firebaseUid === firebaseUser.uid) {
            applyAuthUser(firebaseUser, principalRef.current);
          } else {
            setSessionVerificationRequired(true);
            applyAuthUser(firebaseUser, null);
          }
          webAuthObserverPendingRef.current = false;
          if (
            !signOutPromiseRef.current &&
            !terminalInvalidationLatchRef.current
          ) {
            setLoading(false);
          }
        },
      );
    });

    return () => {
      mounted = false;
      if (IS_NATIVE) {
        document.removeEventListener("visibilitychange", catchUpNativePrivacyAfterForeground);
        window.removeEventListener("focus", catchUpNativePrivacyAfterForeground);
      }
      nativePrivacyReconcileRef.current = () => undefined;
      if (privacyRetryTimer !== null) clearTimeout(privacyRetryTimer);
      if (foregroundRetryTimer !== null) clearTimeout(foregroundRetryTimer);
      void removePrivacyListener?.();
      webAuthRevision += 1;
      webAuthObserverPendingRef.current = false;
      markInitialWebAuthObserverReceived();
      unsubscribe();
    };
  }, [
    applyAuthUser,
    checkAuth,
    validateAccountSession,
    retainCleanupStatus,
  ]);

  // A completed Promise is not a rendered gate. Wait for React to commit the
  // validated destination or recovery UI, then allow a WebView paint before
  // uncovering it. Two frames avoid acknowledging in the pre-paint callback.
  useEffect(() => {
    if (!IS_NATIVE || !nativePrivacyReady || loading ||
        terminalInvalidationLatchRef.current || signOutPromiseRef.current ||
        activePostAuthSettlementRef.current !== null) return;
    let cancelled = false;
    let paintedFrame: number | null = null;
    const preparationSession = getAuthSessionGeneration() ?? 0;
    const preparationRevision = nativeSessionPreparationRevision(nativePrivacyReady.generation, preparationSession,
      nativeCompositionRevision, sessionVerificationRequired);
    const releaseAfterPaint = () => {
      if (cancelled || authGateRef.current.loading ||
          nativePrivacyLatestRef.current?.generation !== nativePrivacyReady.generation ||
          !nativePrivacyLatestRef.current.appIsActive ||
          terminalInvalidationLatchRef.current || signOutPromiseRef.current ||
          activePostAuthSettlementRef.current !== null) return;
      void withinAccountSessionValidationBudget(
        (async () => {
          const owner = snapshotValidatedAuthSessionOwner();
          await prepareNativeSessionPrivacyValidation(nativePrivacyReady.generation, preparationSession,
            sessionVerificationRequired ? null : nativeProfilePreparationExpected(owner?.userId), preparationRevision);
          const current = snapshotValidatedAuthSessionOwner();
          if (cancelled || nativeProfilePreparationRevision() !== nativeCompositionRevision ||
              getAuthSessionGeneration() !== preparationSession || authGateRef.current.sessionVerificationRequired !== sessionVerificationRequired ||
              current?.generation !== owner?.generation || current?.userId !== owner?.userId) {
            throw new Error("Native composition owner changed.");
          }
          return nativePrivacyReady.profilePreparation === true
            ? completeNativeSessionPrivacyValidation(nativePrivacyReady.generation, preparationSession, preparationRevision)
            : completeNativeSessionPrivacyValidation(nativePrivacyReady.generation);
        })(),
        Date.now() + NATIVE_SESSION_PRIVACY_READ_BUDGET_MS,
      ).then((result) => {
        if (cancelled) return;
        if (result.released || !result.shielded) {
          setNativePrivacyReady((pending) =>
            pending?.generation === nativePrivacyReady.generation ? null : pending);
        } else {
          nativePrivacyReconcileRef.current();
        }
      }).catch(() => {
        if (!cancelled) nativePrivacyReconcileRef.current();
      });
    };
    const frame = requestAnimationFrame(() => {
      paintedFrame = requestAnimationFrame(releaseAfterPaint);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (paintedFrame !== null) cancelAnimationFrame(paintedFrame);
    };
  }, [nativePrivacyReady, loading, sessionVerificationRequired, user, nativeCompositionRevision]);

  const startPhoneVerificationAttempt = useCallback(
    async (
      intent: "link" | "replace",
      phoneInput: string,
      options?: { resendCode?: boolean; transport?: "sms" },
    ): Promise<{ autoVerified: boolean; user?: User | null }> => {
      const principal = principalRef.current;
      const currentUser = userRef.current;
      if (!currentUser || !principal) throw new Error("Sign in before verifying a phone number.");
      const uid = currentUser.uid;
      phoneRecovery.requireIdle(uid);
      const phone = phoneInput.trim();
      phoneTransferProofRef.current = null;
      const epoch = ++phoneVerificationEpochRef.current;
      phoneVerificationOwnerRef.current = uid;
      setPhoneVerificationAttempt(null);
      const isNative = Capacitor.isNativePlatform();
      const signal = phoneRecovery.beginNativeStart(isNative);

      try {
        // Continue on an existing, freshly confirmed app binding, including legacy claims.
        if (options?.transport !== "sms" && currentUser.phoneNumber !== phone) {
          const retained = await phoneRecovery.confirmRetainedNativePhone(phone, uid, epoch);
          if (retained) {
            applyAuthUser(retained, principal);
            phoneVerificationOwnerRef.current = null;
            return { autoVerified: true, user: retained };
          }
        }

        const prepareRecaptchaWithTimeout = async () => {
          const timeoutMs = 30_000;
          return new Promise<Awaited<ReturnType<typeof prepareRecaptchaVerifier>>>((resolve, reject) => {
            if (signal?.aborted) {
              reject(Object.assign(new Error("Phone verification was cancelled."), { code: "aborted" }));
              return;
            }
            let settled = false;
            const onAbort = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resetRecaptcha();
              reject(Object.assign(new Error("Phone verification was cancelled."), { code: "aborted" }));
            };
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              signal?.removeEventListener("abort", onAbort);
              resetRecaptcha();
              reject(
                Object.assign(
                  new Error("Sending the verification code took too long. Request a new code."),
                  { code: "phone-verification-start-timeout" },
                ),
              );
            }, timeoutMs);
            signal?.addEventListener("abort", onAbort, { once: true });
            (async () => prepareRecaptchaVerifier("recaptcha-container"))().then(
              (verifier) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                resolve(verifier);
              },
              (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                resetRecaptcha();
                reject(err);
              },
            );
          });
        };

        // Only explicit recovery may use the existing proof-only SMS transport.
        // Ordinary linking never falls back to an isolated sign-in.
        if (options?.transport === "sms" && currentUser.phoneNumber === phone) {
          const context = { expectedUserId: uid, attemptId: crypto.randomUUID(), signal, resendCode: options.resendCode };
          const verifier = isNative ? undefined : await prepareRecaptchaWithTimeout();
          requirePhoneVerificationOwner(uid, epoch);
          const result = await AuthService.startPhoneDeletionVerification(phone, verifier, context);
          requirePhoneVerificationOwner(uid, epoch);
          if ("phoneIdToken" in result) {
            phoneTransferProofRef.current = { token: result.phoneIdToken, userId: uid, epoch, phone };
            let identity: Awaited<ReturnType<typeof AccountIdentityService.claimCurrentUserPhone>>;
            try { identity = await AccountIdentityService.claimCurrentUserPhone(currentUser, result.phoneIdToken); }
            catch (error) {
              requirePhoneVerificationOwner(uid, epoch);
              // UI availability only; the retained proof and backend remain authoritative.
              throw Object.assign(error instanceof Error ? error : new Error("Phone verification failed."), { phoneProofAvailable: true });
            }
            requirePhoneVerificationOwner(uid, epoch);
            if (!AccountIdentityService.hasVerifiedPhone(identity)) throw new Error("Phone verification could not be completed.");
            phoneRecovery.cancelNativeStart();
            phoneTransferProofRef.current = null;
            applyAuthUser(currentUser, principal);
            phoneVerificationOwnerRef.current = null;
            return { autoVerified: true, user: currentUser };
          }
          setPhoneVerificationAttempt({ userId: uid, epoch, phone, intent, verificationId: result.verificationId, proofContext: context });
          return { autoVerified: false };
        }

        const localFixture = !isNative && AuthService.shouldUseLocalDevPhoneVerification(phone);
        let verificationId: string | undefined;
        if ((intent === "link" || !phoneNumberRef.current) && !localFixture && options?.transport !== "sms") {
          const test = await AccountIdentityService.startUatTestPhoneVerification(currentUser, phone);
          requirePhoneVerificationOwner(uid, epoch);
          requireUsablePhoneTestStart(test);
          if (test?.eligible && test.verification_id) verificationId = test.verification_id;
        }

        if (!verificationId) {
          // A previous attempt may have linked Firebase before Hussh saved the claim.
          const linkedUser = localFixture ? null : await finalizeLinkedProviderPhone(phone, uid, epoch);
          requirePhoneVerificationOwner(uid, epoch);
          if (linkedUser) {
            applyAuthUser(linkedUser, principal);
            phoneVerificationOwnerRef.current = null;
            return { autoVerified: true, user: linkedUser };
          }

          const start = intent === "link"
            ? AuthService.startPhoneLinkVerification
            : AuthService.startPhoneReplacementVerification;
          const recaptchaVerifier = isNative || localFixture
            ? undefined : await prepareRecaptchaWithTimeout();
          requirePhoneVerificationOwner(uid, epoch);
          const result = await start.call(AuthService, phone, {
            expectedUserId: uid, resendCode: options?.resendCode, signal, recaptchaVerifier,
          });
          verificationId = result.verificationId;
        }
        requirePhoneVerificationOwner(uid, epoch);
        if (!verificationId) throw new Error("Phone verification could not be started.");
        setPhoneVerificationAttempt({ userId: uid, epoch, phone, intent, verificationId });
        return { autoVerified: false };
      } catch (error) {
        if (!isNative && phoneVerificationEpochRef.current === epoch) resetRecaptcha();
        throw error;
      }
    },
    [applyAuthUser, finalizeLinkedProviderPhone, phoneRecovery, requirePhoneVerificationOwner],
  );

  const startPhoneVerification = useCallback(
    (phone: string, options?: { resendCode?: boolean; transport?: "sms" }) =>
      startPhoneVerificationAttempt("link", phone, options),
    [startPhoneVerificationAttempt],
  );

  const startPhoneReplacement = useCallback(
    (phone: string, options?: { resendCode?: boolean; transport?: "sms" }) =>
      startPhoneVerificationAttempt("replace", phone, options),
    [startPhoneVerificationAttempt],
  );

  const confirmPhoneVerification = useCallback(
    async (verificationCode: string): Promise<User> => {
      const attempt = phoneVerificationAttempt;
      return phoneRecovery.confirmAttempt(attempt, async () => {
        if (!attempt) throw new Error("Request a new verification code.");
        const principal = principalRef.current;
        const currentUser = userRef.current;
        const { userId: uid, epoch, phone, intent, verificationId } = attempt;
        requirePhoneVerificationOwner(uid, epoch);
        if (!currentUser) throw new Error("Sign in before verifying a phone number.");

        let verifiedUser = currentUser;
        let claimed = false;
        if (attempt.proofContext) {
          const retained = phoneTransferProofRef.current;
          const token = retained?.userId === uid && retained.epoch === epoch && retained.phone === phone
            ? retained.token : await AuthService.confirmPhoneDeletionVerification({
              ...attempt.proofContext, verificationId, verificationCode,
            });
          requirePhoneVerificationOwner(uid, epoch);
          phoneTransferProofRef.current = { token, userId: uid, epoch, phone };
          const identity = await AccountIdentityService.claimCurrentUserPhone(currentUser, token);
          requirePhoneVerificationOwner(uid, epoch);
          if (!AccountIdentityService.hasVerifiedPhone(identity)) throw new Error("Phone verification could not be completed.");
        } else if (AuthService.isLocalDevPhoneVerificationId(verificationId)) {
          verifiedUser = await AuthService.confirmLocalDevPhoneVerification({ verificationCode, verificationId });
        } else if (AuthService.isUatPhoneTestVerificationId(verificationId)) {
          const identity = await AccountIdentityService.confirmUatTestPhoneVerification(currentUser, {
            phoneNumber: phone, verificationCode, verificationId,
          });
          if (!AccountIdentityService.hasVerifiedPhone(identity)) {
            throw new Error("Phone verification completed but Hussh could not save the number.");
          }
        } else {
          const linkedUser = await finalizeLinkedProviderPhone(phone, uid, epoch);
          if (linkedUser) {
            verifiedUser = linkedUser;
          } else {
            const confirm = intent === "link"
              ? AuthService.confirmPhoneLinkVerification
              : AuthService.confirmPhoneReplacementVerification;
            try { verifiedUser = await confirm.call(AuthService, {
              verificationCode, verificationId, expectedUserId: uid, phoneNumber: phone,
              requireCurrent: () => requirePhoneVerificationOwner(uid, epoch),
              onConflictProof: token => {
                requirePhoneVerificationOwner(uid, epoch);
                phoneTransferProofRef.current = { token, userId: uid, epoch, phone };
              },
            });
            } catch (error) {
              // The provider refuses any number another sign-in holds, even one a deleted
              // account left behind. The server knows the difference, so it decides once.
              const proof = phoneTransferProofRef.current;
              if (!isPhoneOwnershipConflict(error) || proof?.epoch !== epoch || proof.userId !== uid) throw error;
              await claimReleasedPhone(currentUser, proof.token, phone, error);
              requirePhoneVerificationOwner(uid, epoch);
              claimed = true;
            }
            requirePhoneVerificationOwner(uid, epoch);
            if (verifiedUser.uid !== uid) throw new Error("The verified account changed. Start phone verification again.");
            if (!claimed) await AccountIdentityService.finalizeNativePhoneVerification(verifiedUser, phone);
          }
        }

        requirePhoneVerificationOwner(uid, epoch);
        if (verifiedUser.uid !== uid) throw new Error("The verified account changed. Start phone verification again.");
        if (!Capacitor.isNativePlatform()) resetRecaptcha();
        phoneRecovery.cancelNativeStart();
        phoneTransferProofRef.current = null;
        setPhoneVerificationAttempt(null);
        applyAuthUser(verifiedUser, principal);
        phoneVerificationOwnerRef.current = null;
        return verifiedUser;
      }).catch((error: unknown) => {
        const proof = phoneTransferProofRef.current;
        const available = !!attempt && proof?.userId === attempt.userId && proof.epoch === attempt.epoch &&
          proof.phone === attempt.phone && phoneVerificationEpochRef.current === attempt.epoch && userRef.current?.uid === attempt.userId;
        if (error instanceof Error) Object.assign(error, { phoneProofAvailable: available });
        throw error;
      });
    },
    [applyAuthUser, finalizeLinkedProviderPhone, phoneRecovery, phoneVerificationAttempt, requirePhoneVerificationOwner],
  );

  const confirmPhoneTransfer = useCallback(async (): Promise<User> => {
    const proof = phoneTransferProofRef.current;
    const currentUser = userRef.current;
    if (!proof || !currentUser) throw new Error("Request a fresh real SMS code before transferring this number.");
    requirePhoneVerificationOwner(proof.userId, proof.epoch);
    await AccountIdentityService.transferCurrentUserPhone(currentUser, proof, () =>
      phoneTransferProofRef.current === proof && userRef.current?.uid === currentUser.uid && phoneVerificationEpochRef.current === proof.epoch);
    requirePhoneVerificationOwner(proof.userId, proof.epoch);
    phoneRecovery.cancelNativeStart();
    phoneTransferProofRef.current = null;
    setPhoneVerificationAttempt(null);
    applyAuthUser(currentUser, principalRef.current);
    phoneVerificationOwnerRef.current = null;
    return currentUser;
  }, [applyAuthUser, phoneRecovery, requirePhoneVerificationOwner]);
  const confirmPhoneLinkedDeletion = useCallback((input: LinkedDeletionInput, visitIsCurrent: () => boolean = () => true) => {
    const principal = principalRef.current;
    const owner = snapshotValidatedAuthSessionOwner();
    const uid = userRef.current?.uid;
    const epoch = phoneVerificationEpochRef.current;
    const proof = phoneTransferProofRef.current;
    const releaseChallenge = () => {
      phoneRecovery.cancelNativeStart();
      phoneTransferProofRef.current = null;
      setPhoneVerificationAttempt(null);
      if (!Capacitor.isNativePlatform()) resetRecaptcha();
    };
    const isCurrent = () => {
      const live = principalRef.current;
      if (!owner || !principal || !uid || !visitIsCurrent() || !isValidatedAuthSessionOwnerCurrent(owner) ||
          live?.firebaseUid !== principal.firebaseUid || live.ownerId !== principal.ownerId ||
          live.accountGeneration !== principal.accountGeneration || userRef.current?.uid !== uid ||
          (!input.testCode && phoneTransferProofRef.current !== proof)) return false;
      try { requirePhoneVerificationOwner(uid, epoch); return true; } catch { return false; }
    };
    return confirmLinkedDeletion(input, { user: () => userRef.current, retained: () => phoneTransferProofRef.current?.phone === input.phoneNumber ? phoneTransferProofRef.current : null,
      isCurrent, requireOwner: requirePhoneVerificationOwner, finalize: (verified) => {
        if (!isCurrent()) throw new Error("Your account changed. Sign in again.");
        releaseChallenge(); applyAuthUser(verified, principal); phoneVerificationOwnerRef.current = null; } }).catch((error: unknown) => {
      // A spent proof retires its own challenge, never a newer verification.
      if (isCurrent() && linkedDeletionNeedsFreshProof(apiErrorCode(error)) && proof &&
        proof.phone === input.phoneNumber && phoneTransferProofRef.current === proof &&
        userRef.current?.uid === proof.userId && phoneVerificationOwnerRef.current === proof.userId &&
        phoneVerificationEpochRef.current === proof.epoch &&
        (Capacitor.isNativePlatform() || AuthService.getCurrentUser()?.uid === proof.userId)) {
        releaseChallenge();
        phoneVerificationOwnerRef.current = null;
      }
      throw error;
    });
  }, [applyAuthUser, phoneRecovery, requirePhoneVerificationOwner]);

  const confirmPhoneReplacement = confirmPhoneVerification;

  const beginPostAuthSettlement = useCallback(
    (nextUser: User) => {
      // This entrypoint is reached only after a new interactive credential has
      // succeeded, so it may intentionally establish even the same UID again.
      terminalInvalidationLatchRef.current = null;
      nativeRestoreEpochRef.current.invalidate();
      nativeRestoreSettledRef.current = true;
      postAuthSettlementEpochRef.current += 1;
      const settlementId = postAuthSettlementEpochRef.current;
      activePostAuthSettlementRef.current = settlementId;
      // Interactive login: once this principal is validated, open One on a fresh
      // new chat screen instead of resurrecting an old thread from a prior session.
      pendingFreshLoginNewChatUidRef.current = nextUser.uid;
      webAuthObserverPendingRef.current = false;
      applyAuthUser(nextUser, null);
      publishPendingAuthSessionIdentity(nextUser.uid, true);
      setSessionVerificationRequired(true);
      setLoading(true);
      return settlementId;
    },
    [applyAuthUser],
  );

  const admitPostAuthSettlement = useCallback(async (settlementId: number): Promise<string | null> => {
    const candidate = userRef.current;
    if (!candidate || activePostAuthSettlementRef.current !== settlementId) return null;
    const sdkUser = !IS_NATIVE ? AuthService.getCurrentUser() : null;
    if (!IS_NATIVE && sdkUser?.uid !== candidate.uid) return null;
    const validation = await validateAccountSession(candidate);
    if (activePostAuthSettlementRef.current !== settlementId || userRef.current !== candidate
        || (!IS_NATIVE && AuthService.getCurrentUser() !== sdkUser)) return null;
    if (validation.outcome === "terminal") {
      dispatchAuthSessionInvalidated({ code: validation.code, path: "interactive_admission", userId: candidate.uid });
      return null;
    }
    retainCleanupStatus(candidate.uid, validation);
    if (validation.outcome !== "active") {
      setSessionVerificationRequired(true);
      return null;
    }
    applyAuthUser(candidate, validation.principal);
    setSessionVerificationRequired(false);
    return validation.principal.ownerId;
  }, [validateAccountSession, retainCleanupStatus, applyAuthUser]);

  const completePostAuthSettlement = useCallback((settlementId: number) => {
    if (activePostAuthSettlementRef.current !== settlementId) return;
    activePostAuthSettlementRef.current = null;
    setLoading(false);
  }, []);

  const setNativeUser = useCallback(
    (nextUser: User | null) => {
      console.log("🍎 [AuthContext] Manually setting Native User");
      if (nextUser) {
        const settlement = beginPostAuthSettlement(nextUser);
        void admitPostAuthSettlement(settlement).finally(() => completePostAuthSettlement(settlement));
        return;
      }
      // AuthStep has a confirmed native Apple result. Invalidate any launch or
      // resume restore that started before the Apple sheet completed.
      nativeRestoreEpochRef.current.invalidate();
      nativeRestoreSettledRef.current = true;
      applyAuthUser(null, null);
      setLoading(false);
    },
    [applyAuthUser, beginPostAuthSettlement, admitPostAuthSettlement, completePostAuthSettlement],
  );

  // Memoised so the 130+ useAuth() consumers re-render on an auth fact, not
  // on every render of this provider. Every method above is a stable
  // useCallback, so the dependency list is the state plus those callbacks.
  const value = useMemo<AuthContextType>(
    () => ({
      user,
      loading,
      sessionVerificationRequired,
      accountCleanup: cleanupStatus && cleanupStatus.ownerId === user?.uid ? cleanupStatus.operation : null,
      accountRegistration: registrationStatus && registrationStatus.identityUid === user?.uid ? registrationStatus.recovery : null,
      phoneNumber,
      phoneNumberStatus,
      resolveVerifiedPhoneNumber,
      // Derived
      // Unified Auth State: Authenticated = Identity Verified.
      isAuthenticated: Boolean(user && userId),
      userId,
      accountPrincipal,
      // Methods
      startPhoneVerification,
      confirmPhoneVerification,
      confirmPhoneTransfer, confirmPhoneLinkedDeletion,
      startPhoneReplacement,
      confirmPhoneReplacement,
      signOut,
      checkAuth,
      refreshUser,
      retrySessionVerification,
      beginPostAuthSettlement,
      admitPostAuthSettlement,
      completePostAuthSettlement,
      setNativeUser,
    }),
    [
      user,
      loading,
      sessionVerificationRequired,
      cleanupStatus,
      registrationStatus,
      phoneNumber,
      phoneNumberStatus,
      resolveVerifiedPhoneNumber,
      userId,
      accountPrincipal,
      startPhoneVerification,
      confirmPhoneVerification,
      confirmPhoneTransfer, confirmPhoneLinkedDeletion,
      startPhoneReplacement,
      confirmPhoneReplacement,
      signOut,
      checkAuth,
      refreshUser,
      retrySessionVerification,
      beginPostAuthSettlement,
      admitPostAuthSettlement,
      completePostAuthSettlement,
      setNativeUser,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// ============================================================================
// Hook
// ============================================================================

export function useAuth(): AuthContextType {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}

export function useOptionalAuth(): AuthContextType | null {
  return useContext(AuthContext);
}
