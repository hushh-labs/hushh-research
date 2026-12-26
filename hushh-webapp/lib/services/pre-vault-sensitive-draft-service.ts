"use client";

import {
  GEMINI_RUNTIME_CREDENTIAL_REF,
  GEMINI_RUNTIME_TRANSPORT_REF,
  GEMINI_VERTEX_LOCATION_REF,
  GEMINI_VERTEX_PROJECT_REF,
  OPENAI_RUNTIME_CREDENTIAL_REF,
  PersonalKnowledgeModelService,
  RUNTIME_CREDENTIAL_MODE_REF,
  type GeminiRuntimeTransport,
} from "@/lib/services/personal-knowledge-model-service";
import {
  AI_ACTIVE_CONFIG_ID_REF,
  AI_BYOK_CONFIGS_REF,
  AI_SELECTED_MODEL_REF,
  AI_SELECTED_PROVIDER_REF,
  defaultAiConfigurationLabel,
  type SavedAiConfiguration,
  type SupportedByokProvider,
} from "@/lib/one/ai-selection-vault";
import type { KaiPreferencesUpdate } from "@/lib/services/finance-profile-service";
import {
  addSavedLocation,
  defaultLabelForCategory,
  DuplicateSavedLocationError,
  loadSavedLocations,
  type SavedLocationCategory,
} from "@/lib/one-location/saved-locations";

/**
 * Sensitive setup input has exactly one pre-vault home: process memory.
 *
 * This intentionally is not backed by IndexedDB, Preferences, localStorage,
 * a cookie, or a backend bootstrap record. A reload or sign-out discards the
 * draft; Finish setup encrypts it before any durable PKM write is attempted.
 */
export type PreVaultGeminiRuntimeDraft = {
  transport: GeminiRuntimeTransport;
  credential: string;
  vertexProject: string | null;
  vertexLocation: string | null;
};

/**
 * A finance action may be selected during setup, but its statement or broker
 * connection must not leave the device until Finish setup creates the private
 * vault. This is an intent only: it contains no parsed holdings, Plaid token,
 * or account record.
 */
export type PreVaultFinanceIntent =
  | { kind: "statement"; file: File }
  | { kind: "plaid"; environment: string | null }
  | { kind: "sample" };

export type PreVaultSavedLocationDraft = {
  category: SavedLocationCategory;
  label: string;
  latitude: number;
  longitude: number;
  address: string | null;
};

export type PreVaultAiDraftState = {
  configurations: SavedAiConfiguration[];
  activeConfigId: string | null;
};

const geminiDrafts = new Map<string, PreVaultGeminiRuntimeDraft>();
const aiConfigDrafts = new Map<string, PreVaultAiDraftState>();
const financePreferences = new Map<string, KaiPreferencesUpdate>();
const financeIntents = new Map<string, PreVaultFinanceIntent>();
const savedLocationDrafts = new Map<string, PreVaultSavedLocationDraft>();
const finalizeInFlight = new Map<string, Promise<void>>();
const savedLocationGenerations = new Map<string, number>();
const userClearEpochs = new Map<string, number>();

function nextCounter(counter: Map<string, number>, userId: string): number {
  const next = (counter.get(userId) ?? 0) + 1;
  counter.set(userId, next);
  return next;
}

function currentCounter(counter: Map<string, number>, userId: string): number {
  return counter.get(userId) ?? 0;
}

function normalizeDraft(
  draft: PreVaultGeminiRuntimeDraft,
): PreVaultGeminiRuntimeDraft {
  return {
    transport: draft.transport,
    credential: draft.credential.trim(),
    vertexProject: draft.vertexProject?.trim() || null,
    vertexLocation: draft.vertexLocation?.trim() || null,
  };
}

function assertStored(result: { success: boolean; conflict?: boolean }): void {
  if (!result.success) {
    throw new Error(result.conflict ? "PKM_CONFLICT" : "PKM_WRITE_FAILED");
  }
}

function normalizeSavedLocationDraft(
  draft: PreVaultSavedLocationDraft,
): PreVaultSavedLocationDraft {
  if (
    !Number.isFinite(draft.latitude) ||
    draft.latitude < -90 ||
    draft.latitude > 90 ||
    !Number.isFinite(draft.longitude) ||
    draft.longitude < -180 ||
    draft.longitude > 180
  ) {
    throw new Error("Choose a valid location before continuing.");
  }
  return {
    category: draft.category,
    label: draft.label.trim().slice(0, 40),
    latitude: draft.latitude,
    longitude: draft.longitude,
    address: draft.address?.trim().slice(0, 300) || null,
  };
}

async function matchesPersistedSavedLocation(params: {
  context: { userId: string; vaultKey: string; vaultOwnerToken: string };
  draft: PreVaultSavedLocationDraft;
}): Promise<boolean> {
  const expectedLabel =
    params.draft.label || defaultLabelForCategory(params.draft.category);
  const expectedAddress = params.draft.address?.trim() || null;
  const locations = await loadSavedLocations(params.context);
  return locations.some(
    (location) =>
      location.category === params.draft.category &&
      location.label === expectedLabel &&
      location.latitude === params.draft.latitude &&
      location.longitude === params.draft.longitude &&
      (location.address?.trim() || null) === expectedAddress,
  );
}

export class PreVaultSensitiveDraftService {
  static stageGeminiRuntime(
    userId: string,
    draft: PreVaultGeminiRuntimeDraft,
  ): void {
    const normalized = normalizeDraft(draft);
    if (!userId || !normalized.credential) {
      throw new Error("A Gemini credential is required.");
    }
    geminiDrafts.set(userId, normalized);
  }

  static hasGeminiRuntime(userId: string): boolean {
    return geminiDrafts.has(userId);
  }

  static clearGeminiRuntime(userId: string): void {
    const draft = geminiDrafts.get(userId);
    if (draft) draft.credential = "";
    geminiDrafts.delete(userId);
  }

  static stageAiConfigurations(
    userId: string,
    state: PreVaultAiDraftState,
  ): void {
    if (!userId) throw new Error("A signed-in user is required.");
    const sanitized = state.configurations.map((config) => ({
      ...config,
      apiKey: config.apiKey.trim(),
      label: config.label.trim(),
      model: config.model?.trim() || null,
      vertexProject: config.vertexProject?.trim() || null,
      vertexLocation: config.vertexLocation?.trim() || null,
    }));
    const activeConfigId =
      state.activeConfigId && sanitized.some((c) => c.id === state.activeConfigId)
        ? state.activeConfigId
        : null;
    const activeConfig = activeConfigId
      ? sanitized.find((c) => c.id === activeConfigId) ?? null
      : null;
    if (activeConfig?.provider !== "gemini") {
      this.clearGeminiRuntime(userId);
    }
    aiConfigDrafts.set(userId, {
      configurations: sanitized,
      activeConfigId,
    });
  }

  static setAiConfigDraft(
    userId: string,
    input: {
      id?: string;
      provider: SupportedByokProvider;
      label?: string | null;
      apiKey: string;
      model?: string | null;
      transport?: GeminiRuntimeTransport | null;
      vertexProject?: string | null;
      vertexLocation?: string | null;
    },
    options: { activate?: boolean } = {},
  ): SavedAiConfiguration {
    if (!userId) throw new Error("A signed-in user is required.");
    const trimmedKey = input.apiKey.trim();
    if (!trimmedKey) {
      throw new Error("An API key is required.");
    }
    const current = aiConfigDrafts.get(userId) ?? {
      configurations: [],
      activeConfigId: null,
    };
    const now = Date.now();
    const transport: GeminiRuntimeTransport | null =
      input.provider === "gemini"
        ? input.transport === "vertex_api_key"
          ? "vertex_api_key"
          : "developer_api"
        : null;
    const id =
      input.id?.trim() ||
      (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `cfg_${now}`);
    const existing = current.configurations.find((entry) => entry.id === id);
    const saved: SavedAiConfiguration = {
      id,
      provider: input.provider,
      label:
        (input.label ?? "").trim().slice(0, 64) ||
        defaultAiConfigurationLabel(input.provider, transport),
      apiKey: trimmedKey,
      model: input.model?.trim() || null,
      transport,
      vertexProject:
        transport === "vertex_api_key"
          ? input.vertexProject?.trim() || null
          : null,
      vertexLocation:
        transport === "vertex_api_key"
          ? input.vertexLocation?.trim() || null
          : null,
      createdAtMs: existing?.createdAtMs ?? now,
      updatedAtMs: now,
    };
    const configurations = [
      ...current.configurations.filter((entry) => entry.id !== id),
      saved,
    ].slice(-10);
    const activeConfigId =
      options.activate !== false ? saved.id : current.activeConfigId;
    this.stageAiConfigurations(userId, { configurations, activeConfigId });
    return saved;
  }

  static removeAiConfigDraftByProvider(
    userId: string,
    provider: SupportedByokProvider,
  ): void {
    const state = aiConfigDrafts.get(userId);
    if (!state) return;
    for (const config of state.configurations) {
      if (config.provider === provider) {
        config.apiKey = "";
      }
    }
    const remaining = state.configurations.filter(
      (entry) => entry.provider !== provider,
    );
    const activeConfigId =
      state.activeConfigId &&
      remaining.some((entry) => entry.id === state.activeConfigId)
        ? state.activeConfigId
        : null;
    if (remaining.length === 0) {
      aiConfigDrafts.delete(userId);
      return;
    }
    aiConfigDrafts.set(userId, {
      configurations: remaining,
      activeConfigId,
    });
  }

  static hasStagedProviderKey(
    userId: string,
    provider: SupportedByokProvider,
  ): boolean {
    const state = aiConfigDrafts.get(userId);
    if (!state) return false;
    return state.configurations.some(
      (entry) => entry.provider === provider && entry.apiKey.trim().length > 0,
    );
  }

  static getStagedAiConfigurations(userId: string): PreVaultAiDraftState | null {
    const state = aiConfigDrafts.get(userId);
    if (!state) return null;
    return {
      configurations: state.configurations.map((config) => ({ ...config })),
      activeConfigId: state.activeConfigId,
    };
  }

  static hasActiveStagedAiConfiguration(userId: string): boolean {
    const state = aiConfigDrafts.get(userId);
    if (!state || !state.activeConfigId) return false;
    return state.configurations.some(
      (config) => config.id === state.activeConfigId && config.apiKey.trim().length > 0,
    );
  }

  static clearAiConfigurations(userId: string): void {
    const state = aiConfigDrafts.get(userId);
    if (state) {
      for (const config of state.configurations) {
        config.apiKey = "";
      }
    }
    aiConfigDrafts.delete(userId);
  }

  static clearForUser(userId: string): void {
    // Invalidate captured snapshots before deleting them. A finalizer already
    // awaiting another encrypted write must not dispatch this user's remaining
    // sensitive drafts after sign-out/account switch.
    nextCounter(userClearEpochs, userId);
    this.clearGeminiRuntime(userId);
    this.clearAiConfigurations(userId);
    this.clearFinanceIntent(userId);
    financePreferences.delete(userId);
    this.clearSavedLocation(userId);
  }

  static stageFinancePreferences(userId: string, updates: KaiPreferencesUpdate): void {
    if (!userId) throw new Error("A signed-in user is required.");
    financePreferences.set(userId, { ...updates });
  }

  static stageFinanceIntent(
    userId: string,
    intent: PreVaultFinanceIntent,
  ): void {
    if (!userId) throw new Error("A signed-in user is required.");
    if (intent.kind === "statement" && !(intent.file instanceof File)) {
      throw new Error("A statement file is required.");
    }
    financeIntents.set(userId, intent);
  }

  static hasFinanceIntent(userId: string): boolean {
    return financeIntents.has(userId);
  }

  /**
   * Consume only after vault finalization. Deleting before dispatch prevents a
   * second mount or warm-up from replaying an external connection or raw file.
   */
  static consumeFinanceIntent(userId: string): PreVaultFinanceIntent | null {
    const intent = financeIntents.get(userId) ?? null;
    financeIntents.delete(userId);
    return intent;
  }

  static clearFinanceIntent(userId: string): void {
    financeIntents.delete(userId);
  }

  static stageSavedLocation(
    userId: string,
    draft: PreVaultSavedLocationDraft,
  ): void {
    if (!userId) throw new Error("A signed-in user is required.");
    nextCounter(savedLocationGenerations, userId);
    savedLocationDrafts.set(userId, normalizeSavedLocationDraft(draft));
  }

  static hasSavedLocation(userId: string): boolean {
    return savedLocationDrafts.has(userId);
  }

  static clearSavedLocation(userId: string): void {
    nextCounter(savedLocationGenerations, userId);
    savedLocationDrafts.delete(userId);
  }

  /**
   * Commit every sensitive setup draft through its existing encrypted domain
   * before clearing the volatile origin. A failed write retains only the
   * unfinished in-memory draft for a safe retry.
   */
  static finalizeForVault(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    beforeEffect?: () => Promise<void>;
  }): Promise<void> {
    const previous = finalizeInFlight.get(params.userId);
    const commit = (async () => {
      if (previous) {
        // A later vault session must not inherit the earlier caller's result.
        // Wait for that attempt (including cancellation/failure), then replay
        // the still-current drafts with this caller's authority.
        try {
          await previous;
        } catch {
          // The previous caller receives its own failure. A queued caller is a
          // deliberate retry and must still get a chance to persist the draft.
        }
      }
      await params.beforeEffect?.();
      await this.finalizeCurrentDrafts(params);
    })();

    finalizeInFlight.set(params.userId, commit);
    return commit.finally(() => {
      if (finalizeInFlight.get(params.userId) === commit) {
        finalizeInFlight.delete(params.userId);
      }
    });
  }

  static flushToVault(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    beforeEffect?: () => Promise<void>;
  }): Promise<void> {
    return this.finalizeForVault(params);
  }

  private static async finalizeCurrentDrafts(params: {
    userId: string;
    vaultKey: string;
    vaultOwnerToken: string;
    beforeEffect?: () => Promise<void>;
  }): Promise<void> {
    if (
      !geminiDrafts.has(params.userId) &&
      !aiConfigDrafts.has(params.userId) &&
      !savedLocationDrafts.has(params.userId) &&
      !financePreferences.has(params.userId)
    ) {
      return;
    }

    const finalizationEpoch = currentCounter(userClearEpochs, params.userId);
    const wasCancelled = () =>
      currentCounter(userClearEpochs, params.userId) !== finalizationEpoch;

    commitLoop: while (!wasCancelled()) {
      const aiDraft = aiConfigDrafts.get(params.userId);
      if (aiDraft) {
        const confirmation = {
          confirmedByUser: true as const,
          surface: "web" as const,
          source: "one_setup_ai_access_finalize",
        };
        const activeConfig = aiDraft.activeConfigId
          ? aiDraft.configurations.find((entry) => entry.id === aiDraft.activeConfigId) ?? null
          : null;
        const geminiToMirror =
          (activeConfig?.provider === "gemini" ? activeConfig : null) ??
          aiDraft.configurations.find((entry) => entry.provider === "gemini") ??
          null;
        const openaiToMirror =
          (activeConfig?.provider === "openai" ? activeConfig : null) ??
          aiDraft.configurations.find((entry) => entry.provider === "openai") ??
          null;
        const secretWrites: Array<[string, string]> = [];
        if (aiDraft.configurations.length > 0) {
          secretWrites.push([AI_BYOK_CONFIGS_REF, JSON.stringify(aiDraft.configurations)]);
        }
        if (geminiToMirror) {
          secretWrites.push([GEMINI_RUNTIME_CREDENTIAL_REF, geminiToMirror.apiKey]);
          secretWrites.push([
            GEMINI_RUNTIME_TRANSPORT_REF,
            geminiToMirror.transport === "vertex_api_key" ? "vertex_api_key" : "developer_api",
          ]);
          if (
            geminiToMirror.transport === "vertex_api_key" &&
            geminiToMirror.vertexProject &&
            geminiToMirror.vertexLocation
          ) {
            secretWrites.push([GEMINI_VERTEX_PROJECT_REF, geminiToMirror.vertexProject]);
            secretWrites.push([GEMINI_VERTEX_LOCATION_REF, geminiToMirror.vertexLocation]);
          }
        }
        if (openaiToMirror) {
          secretWrites.push([OPENAI_RUNTIME_CREDENTIAL_REF, openaiToMirror.apiKey]);
        }
        if (activeConfig) {
          secretWrites.push([AI_ACTIVE_CONFIG_ID_REF, activeConfig.id]);
          secretWrites.push([AI_SELECTED_PROVIDER_REF, activeConfig.provider]);
          if (activeConfig.model) {
            secretWrites.push([AI_SELECTED_MODEL_REF, activeConfig.model]);
          }
          secretWrites.push([RUNTIME_CREDENTIAL_MODE_REF, "byok"]);
        } else {
          secretWrites.push([RUNTIME_CREDENTIAL_MODE_REF, "hushh_managed_vertex"]);
        }

        for (const [credentialRef, secret] of secretWrites) {
          await params.beforeEffect?.();
          if (wasCancelled()) return;
          if (aiConfigDrafts.get(params.userId) !== aiDraft) {
            continue commitLoop;
          }
          const result = await PersonalKnowledgeModelService.storeRuntimeSecret({
            userId: params.userId,
            vaultKey: params.vaultKey,
            vaultOwnerToken: params.vaultOwnerToken,
            credentialRef,
            secret,
            confirmation,
            beforeEffect: params.beforeEffect,
          });
          assertStored(result);
        }

        if (wasCancelled()) return;
        await params.beforeEffect?.();
        if (aiConfigDrafts.get(params.userId) === aiDraft) {
          this.clearAiConfigurations(params.userId);
        } else {
          continue;
        }
      }

      const geminiDraft = geminiDrafts.get(params.userId);
      if (geminiDraft) {
        const confirmation = {
          confirmedByUser: true as const,
          surface: "web" as const,
          source: "one_setup_ai_access_finalize",
        };
        const secretRefs: Array<[string, string]> = [
          [GEMINI_RUNTIME_CREDENTIAL_REF, geminiDraft.credential],
          [GEMINI_RUNTIME_TRANSPORT_REF, geminiDraft.transport],
          [RUNTIME_CREDENTIAL_MODE_REF, "byok"],
        ];
        if (geminiDraft.vertexProject) {
          secretRefs.push([
            GEMINI_VERTEX_PROJECT_REF,
            geminiDraft.vertexProject,
          ]);
        }
        if (geminiDraft.vertexLocation) {
          secretRefs.push([
            GEMINI_VERTEX_LOCATION_REF,
            geminiDraft.vertexLocation,
          ]);
        }

        for (const [credentialRef, secret] of secretRefs) {
          await params.beforeEffect?.();
          if (wasCancelled()) return;
          if (geminiDrafts.get(params.userId) !== geminiDraft) {
            continue commitLoop;
          }
          const result = await PersonalKnowledgeModelService.storeRuntimeSecret(
            {
              userId: params.userId,
              vaultKey: params.vaultKey,
              vaultOwnerToken: params.vaultOwnerToken,
              credentialRef,
              secret,
              confirmation,
              beforeEffect: params.beforeEffect,
            },
          );
          assertStored(result);
        }

        if (wasCancelled()) return;
        await params.beforeEffect?.();
        if (geminiDrafts.get(params.userId) === geminiDraft) {
          this.clearGeminiRuntime(params.userId);
        } else {
          continue;
        }
      }

      if (wasCancelled()) return;
      const savedLocationDraft = savedLocationDrafts.get(params.userId);
      if (savedLocationDraft) {
        await params.beforeEffect?.();
        const locationGeneration = currentCounter(
          savedLocationGenerations,
          params.userId,
        );
        if (
          wasCancelled() ||
          savedLocationDrafts.get(params.userId) !== savedLocationDraft
        ) {
          continue;
        }
        try {
          await addSavedLocation({
            context: params,
            input: savedLocationDraft,
          });
        } catch (error) {
          const exactRetry =
            error instanceof DuplicateSavedLocationError &&
            error.existingCategory === savedLocationDraft.category &&
            (await matchesPersistedSavedLocation({
              context: params,
              draft: savedLocationDraft,
            }));
          if (!exactRetry) throw error;
        }

        if (wasCancelled()) return;
        await params.beforeEffect?.();
        if (
          currentCounter(savedLocationGenerations, params.userId) !==
            locationGeneration ||
          savedLocationDrafts.get(params.userId) !== savedLocationDraft
        ) {
          continue;
        }
        this.clearSavedLocation(params.userId);
      }

      if (wasCancelled()) return;
      const preferences = financePreferences.get(params.userId);
      if (preferences) {
        const { KaiProfileService } = await import("@/lib/services/finance-profile-service");
        if (wasCancelled()) return;
        if (financePreferences.get(params.userId) !== preferences) continue;
        await KaiProfileService.savePreferences({
          ...params,
          mode: "onboarding",
          updates: preferences,
          beforeEffect: async () => {
            await params.beforeEffect?.();
            if (wasCancelled() || financePreferences.get(params.userId) !== preferences) {
              throw new Error("Finance setup has changed.");
            }
          },
        });
        if (wasCancelled()) return;
        if (financePreferences.get(params.userId) === preferences) {
          financePreferences.delete(params.userId);
        }
      }

      if (
        !geminiDrafts.has(params.userId) &&
        !aiConfigDrafts.has(params.userId) &&
        !savedLocationDrafts.has(params.userId) &&
        !financePreferences.has(params.userId)
      ) {
        return;
      }
    }
  }
}
