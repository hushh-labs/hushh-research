"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@hushh/morphy/ui/button";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { setupResearchDisclosure } from "./setup/pwm-research-disclosure";
import { useAuth } from "@/lib/firebase/auth-context";
import { useVault } from "@/lib/vault/vault-context";
import { VAULT_CREATE_TITLE } from "@/lib/vault/vault-copy";
import { useFinanceShareContext } from "@/lib/finance-sharing/use-finance-share-context";
import { authorizeSelectedPortfolioReview } from "@/lib/finance-sharing/portfolio-review-authorization";
import { buildOneSetupConnectionsRoute, buildOneChatEntry, buildOneSetupFinanceImportRoute, buildPhoneMandateRoute, ROUTES } from "@/lib/navigation/routes";
import { isPooledSandboxSwitchAvailable } from "@/lib/one/owner-cloud";
import { hasStoredAiKey } from "@/lib/one/setup-runtime-readiness";
import { ApiService } from "@/lib/services/api-service";
import { PreVaultUserStateService as State, type PreVaultUserState } from "@/lib/services/pre-vault-user-state-service";
import { PreVaultSensitiveDraftService } from "@/lib/services/pre-vault-sensitive-draft-service";
import { FinanceSetupDraftService } from "@/lib/services/finance-setup-draft-service";
import { PostUnlockSyncService } from "@/lib/services/post-unlock-sync-service";
import { migrateOnboardingBuffer } from "@/lib/services/onboarding-buffer-migration-service";
import { primeOneSetupResolved } from "@/lib/services/one-setup-exit-service";
import { notifyGeminiRuntimeConfigurationChanged } from "@/lib/connections/gemini-runtime-configuration";
import { hasVerifiedPhoneNumber } from "@/lib/services/phone-mandate-service";
import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { hasExplicitIncompleteSetup } from "@/lib/onboarding/onboarding-journey-phase";

export async function preparePrivateRuntime(userId: string, initial: PreVaultUserState, check: () => void) {
  let state = initial;
  if (!State.hasOneCloudProject(state)) {
    if (state.oneRuntimeSetupChoice === "byok_pending_vault") throw new Error("hosting");
    if (isPooledSandboxSwitchAvailable()) {
      await ApiService.adoptPooledSandbox({ allowCleanSlate: true });
      check();
      await ApiService.reconnectOwnerPod().catch(() => undefined);
    } else {
      await ApiService.selectHostedCloud();
    }
    check();
    state = await State.bootstrapState(userId, { force: true });
    if (!State.hasOneCloudProject(state)) throw new Error("hosting");
  }
  check();
  if (!State.hasOneRuntimeChoice(state) && state.oneRuntimeSetupChoice !== "byok_pending_vault") {
    state = await State.markOneRuntimeChoice(userId, "hushh_managed_vertex");
  }
  if (!State.hasOneRuntimeChoice(state)) throw new Error("runtime");
  return state;
}

/** Mounted inside the phone and existing-vault guards, keyed by the authenticated owner. */
export function ProtectedChatEntry({ children, returnTo }: { children: ReactNode; returnTo: string | null }) {
  const { user, userId, phoneNumber } = useAuth();
  const { vaultKey, vaultOwnerToken, isVaultUnlocked } = useVault();
  const { capture } = useFinanceShareContext();
  const router = useRouter();
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<"key" | "entry" | null>(null);
  const [ready, setReady] = useState(() => {
    const cached = userId ? State.getCachedBootstrapState(userId) : null;
    return Boolean(cached?.hasVault === true && !hasExplicitIncompleteSetup(cached));
  });
  const [create, setCreate] = useState(false);
  const entry = buildOneChatEntry(returnTo);
  const destination = new URL(entry, "https://one.local").searchParams.get("return_to");

  useEffect(() => {
    if (!userId || !user) return;
    let active = true;
    const check = () => {
      if (!active) throw new DOMException("Entry changed", "AbortError");
    };
    async function enter(owner: string, principal: NonNullable<typeof user>) {
      const state = State.getCachedBootstrapState(owner) ?? await State.bootstrapState(owner);
      check();
      // Must match OnboardingJourneyGuard, or the two redirect to each other.
      const incomplete = hasExplicitIncompleteSetup(state);
      if (!incomplete && (state.hasVault || isVaultUnlocked)) {
        if (PreVaultSensitiveDraftService.hasFinanceIntent(owner)) {
          router.replace(buildOneSetupFinanceImportRoute(destination));
          return;
        }
        if (destination) {
          setReady(true);
          router.replace(destination);
        } else {
          setReady(true);
        }
        return;
      }
      // Starting over after a reset goes straight to the new vault.
      if (incomplete && !state.phoneMandateExempt) {
        const cached = AccountIdentityService.peekCachedIdentity(owner);
        const identity = cached?.isStale
          ? await AccountIdentityService.refreshCurrentUserIdentity(principal, { force: true, requireSuccess: true })
          : cached?.data;
        check();
        const verified = typeof identity?.phone_verified === "boolean"
          ? AccountIdentityService.hasVerifiedPhone(identity)
          : state.phoneVerified === true || hasVerifiedPhoneNumber(phoneNumber);
        if (!verified) {
          // Existing vault owners are exempt from generic phone admission.
          // Keep this explicit verification request open until it settles.
          router.replace(`${buildPhoneMandateRoute(destination ?? ROUTES.HOME)}&entry=one`);
          return;
        }
      }
      if (!isVaultUnlocked || !vaultKey || !vaultOwnerToken) {
        setCreate(!state.hasVault);
        return;
      }
      const session = capture();
      if (!session || session.userId !== owner) throw new Error("session");
      const requireOwner = () => {
        check();
        if (!session.isSessionCurrent?.()) throw new DOMException("Owner changed", "AbortError");
      };
      const vault = { userId: owner, vaultKey, vaultOwnerToken };
      requireOwner();
      const runtime = await preparePrivateRuntime(owner, state, requireOwner);
      requireOwner();
      await PreVaultSensitiveDraftService.finalizeForVault({ ...vault, beforeEffect: async () => requireOwner() });
      if (runtime.oneRuntimeSetupChoice === "byok_pending_vault" &&
        !(await hasStoredAiKey(owner, vaultKey, vaultOwnerToken))) {
        requireOwner();
        setFailure("key");
        return;
      }
      requireOwner();
      await PostUnlockSyncService.run({ ...vault, beforeEffect: async () => requireOwner() });
      requireOwner();
      await FinanceSetupDraftService.finalizeForVault({
        ...vault,
        onStatementCommitted: (snapshotId) => {
          if (session.isSessionCurrent?.()) void authorizeSelectedPortfolioReview(session, { kind: "statement", snapshotId }).catch(() => undefined);
        },
      });
      requireOwner();
      const migration = await migrateOnboardingBuffer(vault);
      if (migration.remainingIds.length) throw new Error("draft");
      requireOwner();
      const completed = await State.updatePreVaultState(owner, {
        setupCompleted: true, setupSkipped: false, setupCompletedAt: Date.now(),
        ...(runtime.onboardingCallbackState === "pending" ? {} : {
          onboardingPhase: "root_completion", onboardingJourneyVersion: 1,
          expectedOnboardingJourneyUpdatedAt: runtime.onboardingJourneyUpdatedAt ?? undefined,
        }),
      });
      requireOwner();
      if (!completed.setupCompleted || !completed.hasVault) throw new Error("completion");
      primeOneSetupResolved({ userId: owner, skipped: false, completedAt: completed.setupCompletedAt });
      notifyGeminiRuntimeConfigurationChanged(owner);
      if (PreVaultSensitiveDraftService.hasFinanceIntent(owner)) router.replace(buildOneSetupFinanceImportRoute(destination));
      else if (destination) {
        setReady(true);
        router.replace(destination);
      } else setReady(true);
    }
    void enter(userId, user).catch(() => { if (active) setFailure("entry"); });
    return () => { active = false; };
  }, [attempt, capture, destination, isVaultUnlocked, phoneNumber, router, user, userId, vaultKey, vaultOwnerToken]);

  if (failure === "key") return (
    <div className="mx-auto grid max-w-sm gap-3 px-5 py-12" role="alert">
      <p>Add your personal AI key to open One.</p>
      <Button onClick={() => router.push(buildOneSetupConnectionsRoute(destination))}>AI access settings</Button>
    </div>
  );
  if (failure) return (
    <div className="mx-auto grid max-w-sm gap-3 px-5 py-12" role="alert">
      <p>One couldn’t finish opening your private workspace.</p>
      <Button onClick={() => { setFailure(null); setAttempt((value) => value + 1); }}>Try again</Button>
      <Button onClick={() => router.push(ROUTES.ONE_SETUP_CLOUD)}>Hosting settings</Button>
    </div>
  );
  if (create && user && !isVaultUnlocked) return (
    <VaultUnlockDialog user={user} open dismissible={false} enableGeneratedDefault
      title={VAULT_CREATE_TITLE} description={setupResearchDisclosure().summary} onOpenChange={() => undefined} onSuccess={() => undefined} />
  );
  if (!ready || destination) return <HushhLoader stage="vault" label="Opening One…" />;
  return <>{children}</>;
}
