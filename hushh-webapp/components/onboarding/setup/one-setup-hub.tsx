"use client";

import { VAULT_CREATE_TITLE, VAULT_SETUP_REMINDER } from "@/lib/vault/vault-copy";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { useMarketingPreference } from "@/components/account/use-marketing-preference";
import {
  BufferHandoffScreen,
  GuidedConnectionScreen,
  VaultExplainerScreens,
} from "@/components/onboarding/setup/local-first-vault-sequence";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { useInitialContacts } from "@/components/onboarding/initial-contacts-bridge";
import { InitialContactsOnboardingService as InitialContacts } from "@/lib/services/initial-contacts-onboarding-service";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { Button } from "@hushh/morphy/ui/button";
import styles from "./one-setup-hub.module.css";
import { useAuth } from "@/lib/firebase/auth-context";
import { isPersonalAgentReadyFromCachedFeed } from "@/lib/feed/personal-agent-readiness";
import { useVault } from "@/lib/vault/vault-context";
import { useFinanceShareContext } from "@/lib/finance-sharing/use-finance-share-context";
import { authorizeSelectedPortfolioReview } from "@/lib/finance-sharing/portfolio-review-authorization";
import {
  isOneSetupSurfaceRoute,
  normalizeInternalRouteHref,
  ROUTES,
  buildOneSetupCloudRoute,
  buildOneSetupFinanceImportRoute,
  buildPhoneMandateRoute,
  buildInitialContactsWelcomeRoute,
} from "@/lib/navigation/routes";
import { acknowledgeOneSetupExit } from "@/lib/services/one-setup-exit-service";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";
import { useLocalOnboardingActionHandler } from "@/lib/agent/local-onboarding-actions";
import { useOneConversationSession } from "@/lib/agent/one-conversation-session";
import { useCapabilitySetupStates } from "@/lib/onboarding/use-capability-setup-states";
import { isCapabilitySetupComplete } from "@/lib/services/capability-setup-state-service";
import { isLocalFirstOnboardingEnabled } from "@/lib/onboarding/local-first-flags";
import { migrateOnboardingBuffer } from "@/lib/services/onboarding-buffer-migration-service";
import { ApiService } from "@/lib/services/api-service";
import { PreVaultUserStateService } from "@/lib/services/pre-vault-user-state-service";
import {
  immediateRuntimeChoiceReadiness,
  hasReadyRuntimeChoice,
  hasStoredAiKey,
} from "@/lib/one/setup-runtime-readiness";
import { PreVaultSensitiveDraftService } from "@/lib/services/pre-vault-sensitive-draft-service";
import { FinanceSetupDraftService } from "@/lib/services/finance-setup-draft-service";
import { PostUnlockSyncService } from "@/lib/services/post-unlock-sync-service";
import { notifyGeminiRuntimeConfigurationChanged } from "@/lib/connections/gemini-runtime-configuration";
import { isPooledSandboxSwitchAvailable } from "@/lib/one/owner-cloud";
import { MemoryImportHeader, MemoryImportStep } from "./memory-import-step";
import memoryImportStyles from "./memory-import-step.module.css";
import { ownerChatMemory } from "@/lib/agent/chat-memory-owner";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { DEFAULT_ONE_NAME } from "@/lib/agent/one-name-preference";
import { saveOneName } from "@/lib/agent/one-name-preference-writer";
import { saveOwnerStyleSettings } from "@/lib/agent/owner-style-settings-writer";
import { clearCoreAgentMarkdownCache } from "@/lib/pkm/agent-core-markdown-files";
import { clearAgentPkmContext } from "@/lib/agent/agent-pkm-memory";
import { localCalendarDate } from "@/lib/agent/chat-onboarding/chat-onboarding-progress";
import {
  buildOwnerStyleFromOnboarding,
  clearValueFirstOnboardingDraft,
  getValueFirstOnboardingDraft,
  setPostSetupStarterPrompts,
  updateValueFirstOnboardingDraft,
  type ValueFirstOnboardingDraft,
} from "@/lib/onboarding/value-first-onboarding-state";
import { ValueFirstA2uiOnboarding } from "./value-first-a2ui-onboarding";

/**
 * OneSetupHub: the `/one/setup` value-first conversational A2UI onboarding.
 *
 * Renders immediately at 0ms on frame 1 with a calm 3-step A2UI conversation:
 *   Step 1 — Name your agent (default "One" or custom)
 *   Step 2 — Conversation style (presets + custom option)
 *   Step 3 — Set up your connectors (optional, value-driven) + Finish setup
 *
 * Silently provisions default Private Sandbox + managed Gemini Helium in the
 * background while keeping custom hosting / Own Cloud / BYOK one quiet tap away
 * via "Hosting settings". Preserves every security, phone verification, and
 * mandatory Vault Lock boundary.
 */
export function OneSetupHub() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, userId: ownerId } = useAuth();
  const emailPreference = useMarketingPreference(ownerId ?? null, "setup");
  const initialContacts = useInitialContacts();
  const queueEntryWelcome = useOneConversationSession(
    (state) => state.queueEntryWelcome,
  );
  const { vaultKey, vaultOwnerToken, isVaultUnlocked, getVaultOwnerToken } =
    useVault();
  const { capture: capturePortfolioReviewOwner } = useFinanceShareContext();
  const { byId } = useCapabilitySetupStates({
    enrichVault: true,
    enrichOauth: true,
    enrichRia: true,
  });

  const [draft, setDraft] = useState<ValueFirstOnboardingDraft>(() =>
    getValueFirstOnboardingDraft(ownerId),
  );
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    setDraft(getValueFirstOnboardingDraft(ownerId));
  }, [ownerId]);

  const handleUpdateDraft = useCallback(
    (patch: Partial<ValueFirstOnboardingDraft>) => {
      const next = updateValueFirstOnboardingDraft(ownerId, patch);
      // Finish can run in the same tap that records the last choice.
      draftRef.current = next;
      setDraft(next);
    },
    [ownerId],
  );

  const [dismissing, setDismissing] = useState(false);
  const [finalizationError, setFinalizationError] = useState<string | null>(
    null,
  );
  const [vaultInvitationOpen, setVaultInvitationOpen] = useState(false);
  const [vaultDialogOpen, setVaultDialogOpen] = useState(false);
  const [memoryImportOwner, setMemoryImportOwner] = useState<string | null>(
    null,
  );
  const [memoryImportInitialText, setMemoryImportInitialText] = useState("");
  const memoryImportOpen = Boolean(ownerId && memoryImportOwner === ownerId);
  const memoryImportDraft = useRef<{ userId: string; text: string } | null>(
    null,
  );
  const [provisioningBusy, setProvisioningBusy] = useState(false);
  const [provisioningError, setProvisioningError] = useState<string | null>(
    null,
  );
  const autoProvisionAttemptedRef = useRef<string | null>(null);

  useEffect(() => {
    memoryImportDraft.current = null;
    setMemoryImportInitialText("");
    autoProvisionAttemptedRef.current = null;
    return () => {
      memoryImportDraft.current = null;
    };
  }, [ownerId]);

  const backLayerDepth = memoryImportOpen
    ? 2
    : draft.step === "connectors" || draft.step === "style"
      ? 1
      : 0;

  useBackLayer(ROUTES.ONE_SETUP, backLayerDepth, () => {
    if (dismissing || vaultDialogOpen) return true;
    if (memoryImportOpen) {
      setMemoryImportOwner(null);
      setMemoryImportInitialText("");
      setLocalFirstStage("idle");
      setVaultInvitationOpen(false);
      setFinalizationError(null);
      memoryImportDraft.current = null;
      return true;
    }
    if (draftRef.current.step === "style") {
      handleUpdateDraft({ step: "connectors" });
      return true;
    }
    if (draftRef.current.step === "connectors") {
      handleUpdateDraft({ step: "name" });
      return true;
    }
    return false;
  });

  const localFirstEnabled = isLocalFirstOnboardingEnabled();
  const [localFirstStage, setLocalFirstStage] = useState<
    "idle" | "guided_connection" | "migrating" | "explainer" | "draining"
  >("idle");
  const finalizationInFlightRef = useRef<Promise<void> | null>(null);

  const [prereqSnapshot, setPrereqSnapshot] = useState<{
    userId: string | null;
    cloud: "loading" | "required" | "complete";
    runtime: "loading" | "required" | "complete";
    explicitByok: boolean;
  }>({
    userId: null,
    cloud: "loading",
    runtime: "loading",
    explicitByok: false,
  });

  const prereqMatchesUser = prereqSnapshot.userId === (ownerId ?? null);
  const cloudState = prereqMatchesUser ? prereqSnapshot.cloud : "loading";
  const runtimeChoiceState = prereqMatchesUser
    ? prereqSnapshot.runtime
    : "loading";
  const explicitByok = prereqMatchesUser && prereqSnapshot.explicitByok;

  const [phoneState, setPhoneState] = useState<{
    userId: string | null;
    phone: "loading" | "required" | "complete";
  }>({ userId: null, phone: "loading" });

  const phoneVerified =
    phoneState.userId === (ownerId ?? null) &&
    phoneState.phone === "complete";

  const resolvePhoneVerification = useCallback(async (): Promise<boolean> => {
    if (!ownerId) throw new Error("Account identity is unavailable.");
    const cached = AccountIdentityService.peekCachedIdentity(ownerId);
    if (
      cached &&
      !cached.isStale &&
      typeof cached.data.phone_verified === "boolean"
    ) {
      return AccountIdentityService.hasVerifiedPhone(cached.data);
    }
    if (!cached) {
      const bootstrap = await PreVaultUserStateService.bootstrapState(
        ownerId,
      ).catch(() => null);
      if (bootstrap?.phoneVerified === true) return true;
    }
    const identity = await AccountIdentityService.refreshCurrentUserIdentity(
      user,
      {
        force: true,
        requireSuccess: true,
      },
    );
    if (!identity || typeof identity.phone_verified !== "boolean") {
      throw new Error(
        "Unable to check phone verification. Please try again.",
      );
    }
    return AccountIdentityService.hasVerifiedPhone(identity);
  }, [user, ownerId]);

  useEffect(() => {
    if (!ownerId) {
      setPhoneState({ userId: null, phone: "required" });
      return;
    }
    let active = true;
    const cached = AccountIdentityService.peekCachedIdentity(ownerId);
    const knownPhone =
      cached &&
      !cached.isStale &&
      typeof cached.data.phone_verified === "boolean";
    setPhoneState({
      userId: ownerId,
      phone: knownPhone
        ? AccountIdentityService.hasVerifiedPhone(cached.data)
          ? "complete"
          : "required"
        : "loading",
    });
    void resolvePhoneVerification()
      .then((verified) => {
        if (!active) return;
        setPhoneState({
          userId: ownerId,
          phone: verified ? "complete" : "required",
        });
      })
      .catch(() => {
        if (active) {
          setFinalizationError(
            "Unable to check phone verification. Please try again.",
          );
        }
      });
    return () => {
      active = false;
    };
  }, [ownerId, resolvePhoneVerification]);

  const returnTo = useMemo(() => {
    const raw = normalizeInternalRouteHref(searchParams.get("return_to"));
    if (!raw) return null;
    const path = raw.split(/[?#]/)[0] ?? raw;
    return isOneSetupSurfaceRoute(path) ? null : raw;
  }, [searchParams]);
  const completionTarget = returnTo || ROUTES.HOME;

  /**
   * Silently provision default Private Sandbox + managed Gemini Helium in the
   * background when no custom hosting or BYOK choice is already active.
   */
  const ensureDefaultPrivateSandboxProvisioned = useCallback(async (): Promise<{
    cloudConfirmed: boolean;
    runtimeConfirmed: boolean;
  }> => {
    if (!ownerId) {
      return { cloudConfirmed: false, runtimeConfirmed: false };
    }
    setProvisioningBusy(true);
    setProvisioningError(null);
    try {
      let state =
        PreVaultUserStateService.getCachedBootstrapState(ownerId) ??
        (await PreVaultUserStateService.bootstrapState(ownerId, {
          force: true,
        }).catch(() => null));

      let cloudConfirmed = state
        ? PreVaultUserStateService.hasOneCloudProject(state)
        : false;
      const isByokSelected =
        state?.oneRuntimeSetupChoice === "byok_pending_vault";

      if (!cloudConfirmed && !isByokSelected) {
        if (
          isPooledSandboxSwitchAvailable() &&
          typeof ApiService?.adoptPooledSandbox === "function"
        ) {
          await ApiService.adoptPooledSandbox({ allowCleanSlate: true });
          if (typeof ApiService.reconnectOwnerPod === "function") {
            await ApiService.reconnectOwnerPod().catch(() => undefined);
          }
          state = await PreVaultUserStateService.bootstrapState(ownerId, {
            force: true,
          }).catch(() => state);
          cloudConfirmed = state
            ? PreVaultUserStateService.hasOneCloudProject(state)
            : true;
        } else if (typeof ApiService?.selectHostedCloud === "function") {
          await ApiService.selectHostedCloud();
          state = await PreVaultUserStateService.bootstrapState(ownerId, {
            force: true,
          }).catch(() => state);
          cloudConfirmed = state
            ? PreVaultUserStateService.hasOneCloudProject(state)
            : true;
        }
      }

      let runtimeConfirmed = state
        ? await hasReadyRuntimeChoice({
            userId: ownerId,
            state,
            vaultKey,
            vaultOwnerToken,
          })
        : false;

      if (!runtimeConfirmed && !isByokSelected) {
        if (typeof PreVaultUserStateService.markOneRuntimeChoice === "function") {
          const updated = await PreVaultUserStateService.markOneRuntimeChoice(
            ownerId,
            "hushh_managed_vertex",
          ).catch(() => null);
          if (updated) {
            state = updated;
            runtimeConfirmed = await hasReadyRuntimeChoice({
              userId: ownerId,
              state: updated,
              vaultKey,
              vaultOwnerToken,
            });
          }
        }
      }

      setPrereqSnapshot({
        userId: ownerId,
        cloud: cloudConfirmed ? "complete" : "required",
        runtime: runtimeConfirmed ? "complete" : "required",
        explicitByok: state?.oneRuntimeSetupChoice === "byok_pending_vault",
      });
      return { cloudConfirmed, runtimeConfirmed };
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : "Could not prepare your private workspace right now.";
      setProvisioningError(message);
      return {
        cloudConfirmed: prereqSnapshot.cloud === "complete",
        runtimeConfirmed: prereqSnapshot.runtime === "complete",
      };
    } finally {
      setProvisioningBusy(false);
    }
  }, [
    ownerId,
    prereqSnapshot.cloud,
    prereqSnapshot.runtime,
    vaultKey,
    vaultOwnerToken,
  ]);

  useEffect(() => {
    if (!ownerId) {
      setPrereqSnapshot({
        userId: null,
        cloud: "required",
        runtime: "required",
        explicitByok: false,
      });
      return;
    }
    let active = true;
    let verification = 0;

    const project = (
      state: Parameters<typeof PreVaultUserStateService.hasOneCloudProject>[0],
      ready = immediateRuntimeChoiceReadiness(
        ownerId,
        state,
        Boolean(vaultKey && vaultOwnerToken),
      ),
    ) => ({
      userId: ownerId,
      cloud: PreVaultUserStateService.hasOneCloudProject(state)
        ? ("complete" as const)
        : ("required" as const),
      runtime:
        ready === null
          ? ("loading" as const)
          : ready
            ? ("complete" as const)
            : ("required" as const),
      explicitByok: state?.oneRuntimeSetupChoice === "byok_pending_vault",
    });

    const publish = (state: Parameters<typeof project>[0]) => {
      const revision = ++verification;
      const snapshot = project(state);
      setPrereqSnapshot(snapshot);
      if (
        snapshot.cloud === "complete" &&
        snapshot.runtime === "required" &&
        !snapshot.explicitByok &&
        typeof ApiService?.getPersonalAgentStatus === "function"
      ) {
        void ApiService.getPersonalAgentStatus()
          .then(async (status) => {
            if (!active || revision !== verification) return;
            if (
              status?.hostingMode === "hussh_pods" &&
              (status.deploymentTarget === "ace" || status.state === "active")
            ) {
              const updated =
                typeof PreVaultUserStateService.markOneRuntimeChoice ===
                "function"
                  ? await PreVaultUserStateService.markOneRuntimeChoice(
                      ownerId,
                      "hushh_managed_vertex",
                    ).catch(() => null)
                  : null;
              if (!active || revision !== verification) return;
              setPrereqSnapshot(project(updated ?? state, true));
            }
          })
          .catch(() => undefined);
      }
      if (snapshot.runtime !== "loading") return;
      void hasReadyRuntimeChoice({
        userId: ownerId,
        state,
        vaultKey,
        vaultOwnerToken,
      }).then((ready) => {
        if (active && revision === verification) {
          setPrereqSnapshot(project(state, ready));
        }
      });
    };

    const unsubscribe = CacheService.getInstance().subscribe((event) => {
      if (
        !active ||
        event.type !== "set" ||
        event.key !== CACHE_KEYS.PRE_VAULT_BOOTSTRAP(ownerId)
      ) {
        return;
      }
      const saved = PreVaultUserStateService.getCachedBootstrapState(ownerId);
      if (saved) publish(saved);
    });

    const cleanup = () => {
      active = false;
      unsubscribe();
    };

    const cached = PreVaultUserStateService.getCachedBootstrapState(ownerId);
    if (cached) {
      publish(cached);
      void PreVaultUserStateService.bootstrapState(ownerId, { force: true })
        .then((state) => {
          if (active) publish(state);
        })
        .catch(() => undefined);
      return cleanup;
    }

    setPrereqSnapshot({
      userId: ownerId,
      cloud: "loading",
      runtime: "loading",
      explicitByok: false,
    });
    void PreVaultUserStateService.bootstrapState(ownerId)
      .then((state) => {
        if (!active) return;
        publish(state);
      })
      .catch(() => {
        if (active) {
          setPrereqSnapshot({
            userId: ownerId,
            cloud: "required",
            runtime: "required",
            explicitByok: false,
          });
        }
      });
    return cleanup;
  }, [isVaultUnlocked, ownerId, vaultKey, vaultOwnerToken]);

  // Quietly auto-provision Private Sandbox + managed Gemini Helium once phone
  // verification is confirmed and prerequisites are still unconfigured (never
  // overriding an explicit BYOK selection).
  useEffect(() => {
    if (
      !ownerId ||
      !phoneVerified ||
      explicitByok ||
      cloudState === "loading" ||
      runtimeChoiceState === "loading"
    ) {
      return;
    }
    if (cloudState === "complete" && runtimeChoiceState === "complete") {
      return;
    }
    const attemptKey = `${ownerId}:${cloudState}:${runtimeChoiceState}`;
    if (autoProvisionAttemptedRef.current === attemptKey) return;
    autoProvisionAttemptedRef.current = attemptKey;
    void ensureDefaultPrivateSandboxProvisioned();
  }, [
    cloudState,
    ensureDefaultPrivateSandboxProvisioned,
    explicitByok,
    ownerId,
    phoneVerified,
    runtimeChoiceState,
  ]);

  const connectedCapabilityIds = useMemo(() => {
    const connected = new Set<string>();
    for (const [id, status] of Object.entries(byId)) {
      if (isCapabilitySetupComplete(status)) {
        connected.add(id);
      }
    }
    return connected;
  }, [byId]);

  const cloudComplete = cloudState === "complete";
  const runtimeChoiceComplete = runtimeChoiceState === "complete";
  const setupPrerequisitesComplete =
    cloudComplete && phoneVerified && runtimeChoiceComplete;
  const byokKeyRequired = explicitByok && runtimeChoiceState === "required";

  // Allow Finish setup when phone is verified and the user isn't blocked on a
  // missing explicit BYOK key; silent default provisioning completes inline if needed.
  const canAutoProvisionOnFinish =
    !explicitByok &&
    (typeof ApiService?.adoptPooledSandbox === "function" ||
      typeof ApiService?.selectHostedCloud === "function" ||
      cloudComplete) &&
    (typeof PreVaultUserStateService.markOneRuntimeChoice === "function" ||
      runtimeChoiceComplete);

  const canFinishSetup =
    !dismissing &&
    phoneVerified &&
    !byokKeyRequired &&
    (setupPrerequisitesComplete || canAutoProvisionOnFinish);

  usePublishVoiceSurfaceMetadata({
    screenId: "one_setup_hub",
    title: memoryImportOpen ? "Import memory" : "Set up One",
    purpose: memoryImportOpen
      ? "Optionally bring memory from another AI. Copy the prompt, paste its reply, then Finish setup or Skip."
      : "Guided setup for One: choose a name, connect optional apps, pick your conversation style, and finish setup.",
    actions: dismissing
      ? []
      : memoryImportOpen
        ? [
            {
              id: "memory_import_finish",
              actionId: "setup.hub_master_ack",
              label: "Finish setup",
              purpose:
                "Import pasted details into private memory, or continue if empty.",
            },
            {
              id: "memory_import_skip",
              actionId: "setup.memory_import_skip",
              label: "Skip",
              purpose: "Continue without importing this draft.",
            },
          ]
        : canFinishSetup
          ? [
              {
                id: "master_ack",
                actionId: "setup.hub_continue",
                label: "Finish setup",
                purpose: "Complete setup and open chat.",
              },
            ]
          : [],
  });

  const shouldShowContactsWelcome = useCallback(() => {
    if (!ownerId) return false;
    const bootstrap = PreVaultUserStateService.getCachedBootstrapState(ownerId);
    return (
      bootstrap?.initialContactsWelcomeAcknowledged === false ||
      InitialContacts.getSnapshot().ownerId === ownerId
    );
  }, [ownerId]);

  const resolveFinalizedSetupTarget = useCallback(() => {
    const target =
      ownerId && PreVaultSensitiveDraftService.hasFinanceIntent(ownerId)
        ? buildOneSetupFinanceImportRoute(returnTo)
        : completionTarget;
    return shouldShowContactsWelcome()
      ? buildInitialContactsWelcomeRoute(target)
      : target;
  }, [completionTarget, returnTo, shouldShowContactsWelcome, ownerId]);

  const completeSetupAfterVault = useCallback(async (): Promise<void> => {
    if (!ownerId) {
      router.replace(completionTarget);
      return;
    }
    if (!vaultKey || !vaultOwnerToken) {
      throw new Error("Not ready yet. Try again.");
    }
    if (finalizationInFlightRef.current) {
      return finalizationInFlightRef.current;
    }

    const finalize = (async () => {
      setFinalizationError(null);
      await PreVaultSensitiveDraftService.finalizeForVault({
        userId: ownerId,
        vaultKey,
        vaultOwnerToken,
      });
      const bootstrap =
        PreVaultUserStateService.getCachedBootstrapState(ownerId) ??
        (await PreVaultUserStateService.bootstrapState(ownerId, {
          force: true,
        }));
      if (
        bootstrap.oneRuntimeSetupChoice === "byok_pending_vault" &&
        !(await hasStoredAiKey(ownerId, vaultKey, vaultOwnerToken))
      ) {
        throw new Error(
          "Your selected AI key was not saved. Open Hosting settings to update it.",
        );
      }

      // Persist agent name and conversation style into encrypted Core Files
      // (`identity._private_agent_preferences` and `identity.communication_preferences`,
      // backing `soul.md` and `style.md`).
      const activeDraft = draftRef.current;
      if (
        activeDraft.agentName &&
        activeDraft.agentName !== DEFAULT_ONE_NAME &&
        typeof saveOneName === "function"
      ) {
        await saveOneName({
          userId: ownerId,
          vaultKey,
          vaultOwnerToken,
          name: activeDraft.agentName,
          surface: "web",
          isCurrent: () => true,
        }).catch(() => undefined);
      }

      if (typeof saveOwnerStyleSettings === "function") {
        const styleSettings = buildOwnerStyleFromOnboarding(activeDraft);
        const savedStyle = await saveOwnerStyleSettings({
          userId: ownerId,
          vaultKey,
          vaultOwnerToken,
          settings: styleSettings,
        }).catch(() => false);
        if (savedStyle) {
          clearCoreAgentMarkdownCache(ownerId);
          clearAgentPkmContext(ownerId, { preserveMarkdown: true });
        }
      }

      // Mark chat onboarding completed so Home Chat lands directly on curated
      // Turn-1 Suggested Prompts instead of re-asking Name & Tone.
      if (typeof PreVaultUserStateService.syncOneChatOnboarding === "function") {
        const answered: ("name" | "tone")[] = [];
        const skipped: ("name" | "tone")[] = [];
        if (activeDraft.nameAnswered) answered.push("name");
        else skipped.push("name");
        if (activeDraft.styleAnswered) answered.push("tone");
        else skipped.push("tone");
        await PreVaultUserStateService.syncOneChatOnboarding(ownerId, {
          version: 1,
          status: "completed",
          answered,
          skipped,
          completedOn: localCalendarDate(),
          tipDismissedOn: null,
        }).catch(() => undefined);
      }

      await PostUnlockSyncService.run({
        userId: ownerId,
        vaultKey,
        vaultOwnerToken,
      });
      await FinanceSetupDraftService.finalizeForVault({
        userId: ownerId,
        vaultKey,
        vaultOwnerToken,
        onStatementCommitted: (snapshotId) => {
          const owner = capturePortfolioReviewOwner();
          if (owner?.userId === ownerId) {
            void authorizeSelectedPortfolioReview(owner, {
              kind: "statement",
              snapshotId,
            }).catch(() => undefined);
          }
        },
      });
      notifyGeminiRuntimeConfigurationChanged(ownerId);

      // Prepare tailored Turn-1 Suggested Prompts for Home Chat based on
      // connected apps and the ones they chose to connect.
      const connectedForPrompts = [
        ...connectedCapabilityIds,
        ...activeDraft.selectedConnectors,
      ];
      setPostSetupStarterPrompts(ownerId, connectedForPrompts);

      const completion = acknowledgeOneSetupExit({
        userId: ownerId,
        skipped: false,
        isVaultUnlocked: true,
        vaultKey,
        vaultOwnerToken,
      });
      if (!shouldShowContactsWelcome()) queueEntryWelcome(ownerId);
      await completion;

      const imported = memoryImportDraft.current;
      if (imported?.userId === ownerId && imported.text.trim()) {
        const memory = ownerChatMemory({
          userId: ownerId,
          vaultKey,
          vaultEpoch: snapshotVaultSessionEpoch(),
          token: vaultOwnerToken,
          readToken: getVaultOwnerToken,
        });
        const conversationId = "onboarding-memory-import";
        void memory.registerSnapshot({
          conversationId,
          messages: [
            {
              id: crypto.randomUUID(),
              conversationId,
              role: "user",
              content: imported.text,
            },
          ],
        });
        memoryImportDraft.current = null;
      }

      clearValueFirstOnboardingDraft(ownerId);
      setVaultDialogOpen(false);
      setVaultInvitationOpen(false);
      if (localFirstEnabled) {
        setLocalFirstStage("draining");
        return;
      }
      router.replace(resolveFinalizedSetupTarget());
    })();

    finalizationInFlightRef.current = finalize;
    try {
      await finalize;
    } catch (error) {
      setMemoryImportInitialText(
        memoryImportDraft.current?.userId === ownerId
          ? memoryImportDraft.current.text
          : "",
      );
      setLocalFirstStage("idle");
      setVaultDialogOpen(false);
      setVaultInvitationOpen(false);
      setFinalizationError(
        error instanceof Error
          ? error.message
          : "Couldn't save your setup. Try again.",
      );
      throw error;
    } finally {
      if (finalizationInFlightRef.current === finalize) {
        finalizationInFlightRef.current = null;
      }
    }
  }, [
    completionTarget,
    connectedCapabilityIds,
    queueEntryWelcome,
    resolveFinalizedSetupTarget,
    shouldShowContactsWelcome,
    localFirstEnabled,
    router,
    ownerId,
    vaultKey,
    vaultOwnerToken,
    getVaultOwnerToken,
    capturePortfolioReviewOwner,
  ]);

  useEffect(() => {
    if (
      !vaultInvitationOpen ||
      !isVaultUnlocked ||
      !vaultKey ||
      !vaultOwnerToken ||
      !ownerId ||
      finalizationInFlightRef.current
    ) {
      return;
    }
    setDismissing(true);
    void completeSetupAfterVault()
      .catch(() => undefined)
      .finally(() => setDismissing(false));
  }, [
    completeSetupAfterVault,
    isVaultUnlocked,
    vaultInvitationOpen,
    vaultKey,
    vaultOwnerToken,
    ownerId,
  ]);

  useEffect(() => {
    if (!localFirstEnabled || localFirstStage !== "draining") return;

    let active = true;
    const watchdog = setTimeout(() => {
      if (active) router.replace(resolveFinalizedSetupTarget());
    }, 8000);

    if (!ownerId || !vaultKey || !vaultOwnerToken) {
      return () => {
        active = false;
        clearTimeout(watchdog);
      };
    }

    void migrateOnboardingBuffer({
      userId: ownerId,
      vaultKey,
      vaultOwnerToken,
    })
      .catch((error) => {
        console.warn(
          "[OneSetupHub] Could not finish moving buffered details into Agent One:",
          error instanceof Error ? error.name : "UnknownError",
        );
      })
      .finally(() => {
        if (active) router.replace(resolveFinalizedSetupTarget());
      });

    return () => {
      active = false;
      clearTimeout(watchdog);
    };
  }, [
    resolveFinalizedSetupTarget,
    localFirstEnabled,
    localFirstStage,
    router,
    ownerId,
    vaultKey,
    vaultOwnerToken,
  ]);

  const runGuidedConnection = async () => {
    setLocalFirstStage("migrating");
    if (ownerId) {
      await migrateOnboardingBuffer({
        userId: ownerId,
        vaultKey,
        vaultOwnerToken,
      }).catch((error) => {
        console.warn(
          "[OneSetupHub] Pre-vault buffer pass failed; continuing to vault setup:",
          error,
        );
      });
    }
    setLocalFirstStage("explainer");
  };

  const handleMasterAck = async (memoryText?: string) => {
    if (dismissing) {
      return {
        status: "blocked" as const,
        summary: "Setup is already being finished.",
      };
    }
    if (!ownerId) {
      router.replace(completionTarget);
      return { status: "started" as const, summary: "Opening home." };
    }
    setDismissing(true);
    try {
      let phoneConfirmed = phoneVerified;
      if (!phoneConfirmed) {
        phoneConfirmed = await resolvePhoneVerification();
        setFinalizationError(null);
        setPhoneState({
          userId: ownerId,
          phone: phoneConfirmed ? "complete" : "required",
        });
      }
      if (!phoneConfirmed) {
        toast.info("Verify your phone first.", {
          action: {
            label: "Verify",
            onClick: () =>
              router.push(buildPhoneMandateRoute(ROUTES.ONE_SETUP)),
          },
        });
        return {
          status: "blocked" as const,
          summary: "Verify your phone first.",
        };
      }

      let cloudConfirmed = cloudComplete;
      const cachedRuntimeState =
        PreVaultUserStateService.getCachedBootstrapState(ownerId);
      let runtimeChoiceConfirmed = cachedRuntimeState
        ? await hasReadyRuntimeChoice({
            userId: ownerId,
            state: cachedRuntimeState,
            vaultKey,
            vaultOwnerToken,
          })
        : runtimeChoiceComplete;

      if (!cloudConfirmed || !runtimeChoiceConfirmed) {
        const provisioned = await ensureDefaultPrivateSandboxProvisioned();
        cloudConfirmed = provisioned.cloudConfirmed;
        runtimeChoiceConfirmed = provisioned.runtimeConfirmed;
      }

      if (!cloudConfirmed || !runtimeChoiceConfirmed) {
        try {
          const currentState = await PreVaultUserStateService.bootstrapState(
            ownerId,
            { force: true },
          );
          cloudConfirmed =
            PreVaultUserStateService.hasOneCloudProject(currentState);
          runtimeChoiceConfirmed = await hasReadyRuntimeChoice({
            userId: ownerId,
            state: currentState,
            vaultKey,
            vaultOwnerToken,
          });
          setPrereqSnapshot({
            userId: ownerId,
            cloud: cloudConfirmed ? "complete" : "required",
            runtime: runtimeChoiceConfirmed ? "complete" : "required",
            explicitByok:
              currentState?.oneRuntimeSetupChoice === "byok_pending_vault",
          });
        } catch (error) {
          console.warn(
            "[OneSetupHub] Could not verify the root setup prerequisites:",
            error,
          );
        }
      }

      if (!cloudConfirmed || !runtimeChoiceConfirmed) {
        toast.info("Finish your agent setup.", {
          action: {
            label: "Open settings",
            onClick: () => router.push(buildOneSetupCloudRoute(returnTo)),
          },
        });
        return {
          status: "blocked" as const,
          summary: "Finish your agent setup.",
        };
      }

      if (memoryText !== undefined) {
        if (memoryText.trim()) {
          if (
            memoryImportDraft.current?.userId !== ownerId ||
            memoryImportDraft.current.text !== memoryText
          ) {
            memoryImportDraft.current = { userId: ownerId, text: memoryText };
          }
        } else {
          memoryImportDraft.current = null;
        }
      }

      if (!isVaultUnlocked) {
        if (localFirstEnabled) {
          setLocalFirstStage("guided_connection");
          return {
            status: "succeeded" as const,
            summary: "Continue to connect Agent One.",
          };
        }
        setVaultInvitationOpen(true);
        setVaultDialogOpen(true);
        return {
          status: "succeeded" as const,
          summary: VAULT_SETUP_REMINDER,
        };
      }

      await completeSetupAfterVault();
      return {
        status: "succeeded" as const,
        summary: "Setup complete. Continuing.",
        routeAfter: resolveFinalizedSetupTarget(),
      };
    } catch {
      if (!phoneVerified) {
        setFinalizationError(
          "Unable to check phone verification. Please try again.",
        );
      }
      return {
        status: "failed" as const,
        summary: "Could not save your setup. Try again.",
      };
    } finally {
      setDismissing(false);
    }
  };

  useLocalOnboardingActionHandler("setup.hub_continue", async () => {
    return handleMasterAck("");
  });

  const localFirstSequenceActive =
    localFirstEnabled && localFirstStage !== "idle" && Boolean(user);
  const storyTakeoverActive = localFirstSequenceActive;

  return (
    <AppPageShell
      as="main"
      width="agent"
      headerContentSpacing="compact"
      fitContent
      className={`relative isolate ${memoryImportOpen ? memoryImportStyles.page : styles.hubPage}`}
      nativeTest={{
        routeId: "/one/setup",
        marker: "native-route-one-setup",
        authState: "authenticated",
        dataState: "loaded",
      }}
    >
      {!storyTakeoverActive ? (
        <AppPageHeaderRegion className={styles.hubHeader}>
          {memoryImportOpen ? (
            <MemoryImportHeader
              busy={dismissing}
              onSkip={() => void handleMasterAck("")}
            />
          ) : (
            <div className="mx-auto w-full max-w-[36rem]">
              <PageHeader
                title="Set up One"
                accent="neutral"
                className={styles.setupHeader}
              />
            </div>
          )}
        </AppPageHeaderRegion>
      ) : null}

      <AppPageContentRegion
        className={memoryImportOpen ? memoryImportStyles.content : undefined}
      >
        {localFirstSequenceActive ? (
          localFirstStage === "guided_connection" ||
          localFirstStage === "migrating" ? (
            <GuidedConnectionScreen
              agentReady={
                ownerId ? isPersonalAgentReadyFromCachedFeed(ownerId) : false
              }
              busy={localFirstStage === "migrating"}
              onContinue={() => void runGuidedConnection()}
            />
          ) : localFirstStage === "explainer" ? (
            <VaultExplainerScreens
              onComplete={() => {
                setVaultInvitationOpen(true);
                setVaultDialogOpen(true);
              }}
            />
          ) : (
            <BufferHandoffScreen />
          )
        ) : memoryImportOpen ? (
          <MemoryImportStep
            key={ownerId}
            busy={dismissing}
            onFinish={handleMasterAck}
            initialText={memoryImportInitialText}
          />
        ) : (
          <ValueFirstA2uiOnboarding
            ownerDisplayName={user?.displayName}
            draft={draft}
            onUpdateDraft={handleUpdateDraft}
            connectedCapabilityIds={connectedCapabilityIds}
            returnTo={returnTo}
            phoneState={
              phoneState.userId === (ownerId ?? null)
                ? phoneState.phone
                : "loading"
            }
            byokKeyRequired={byokKeyRequired}
            provisioningBusy={provisioningBusy}
            provisioningError={provisioningError}
            onRetryProvisioning={() =>
              void ensureDefaultPrivateSandboxProvisioned()
            }
            canFinish={canFinishSetup}
            finishing={dismissing}
            onFinish={() => handleMasterAck("")}
            onOpenMemoryImport={() => {
              if (ownerId) setMemoryImportOwner(ownerId);
            }}
            onNavigateConnector={(href) => {
              router.push(href);
            }}
            initialContactsAvailable={
              initialContacts.ownerId === ownerId &&
              initialContacts.source !== "none"
            }
            initialContactsStatus={initialContacts.status}
            initialContactsConnectedCount={
              initialContacts.result?.autoConnectedCount ?? 0
            }
            onStartInitialContacts={() => InitialContacts.startSource()}
            emailPreference={emailPreference}
          />
        )}

        {finalizationError ? (
          <div
            role="alert"
            className="mx-auto mt-4 flex w-full max-w-[36rem] flex-wrap items-center justify-between gap-3 rounded-[var(--app-card-radius-compact)] border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
          >
            <span>{finalizationError}</span>
            {!memoryImportOpen ? (
              <Button
                type="button"
                variant="none"
                effect="fade"
                onClick={() => void handleMasterAck("")}
              >
                Try again
              </Button>
            ) : null}
          </div>
        ) : null}
      </AppPageContentRegion>

      {user ? (
        <VaultUnlockDialog
          user={user}
          open={vaultDialogOpen}
          onOpenChange={setVaultDialogOpen}
          dismissible={false}
          enableGeneratedDefault
          title={VAULT_CREATE_TITLE}
          description="This password keeps your private information locked. Only you can open it. Not even we can read it."
          onSuccess={() => undefined}
        />
      ) : null}
    </AppPageShell>
  );
}
