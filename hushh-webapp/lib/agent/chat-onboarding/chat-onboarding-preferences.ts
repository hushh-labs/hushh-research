"use client";

/**
 * Saves the selected onboarding reply style immediately to encrypted memory.
 *
 * Uses a typed structured write through `PkmWriteCoordinator` into
 * `identity.communication_preferences` (the closed OwnerStyleSettings contract
 * backing both live turn instructions and `style.md`), then invalidates the
 * in-memory Core markdown and PKM context caches so `style.md` reflects the
 * chosen style at 0ms.
 */
import { clearAgentPkmContext } from "@/lib/agent/agent-pkm-memory";
import {
  CHAT_ONBOARDING_TONE_LABEL,
  type ChatOnboardingTone,
} from "@/lib/agent/chat-onboarding/chat-onboarding-script";
import { ownerStyleFromBranch, type OwnerStyleSettings } from "@/lib/agent/owner-style-settings";
import { clearCoreAgentMarkdownCache } from "@/lib/pkm/agent-core-markdown-files";
import { projectStyleSettingsToFile } from "@/lib/pkm/style-file-projection";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";

export const CHAT_ONBOARDING_PKM_DOMAIN = "identity" as const;
export const COMMUNICATION_PREFERENCES_BRANCH = "communication_preferences" as const;

/** Compiled standing style settings backing both chat turns and `style.md`. */
export const ONBOARDING_TONE_STYLE: Record<
  ChatOnboardingTone,
  Pick<OwnerStyleSettings, "tone" | "length" | "avoid_em_dashes" | "owner_style_note">
> = {
  short_direct: {
    tone: "direct",
    length: "short",
    avoid_em_dashes: true,
    owner_style_note:
      "Bottom line first, crisp bullets, zero fluff. Skip filler openings and lead with actions.",
  },
  casual: {
    tone: "warm",
    length: "balanced",
    avoid_em_dashes: true,
    owner_style_note:
      "Natural, conversational, and easy to scan with clear conclusions and helpful next steps.",
  },
  detailed: {
    tone: "executive",
    length: "detailed",
    avoid_em_dashes: true,
    owner_style_note:
      "Clear headings, scannable tables, and thorough step-by-step reasoning with labeled links.",
  },
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Merge selected answers into `identity.communication_preferences`.
 * Only supplied fields are written; existing preferred_name or language stays intact.
 */
export function mergeCommunicationPreferences(
  currentDomainData: Record<string, unknown> | null | undefined,
  answers: { name: string | null; tone: ChatOnboardingTone | null },
  savedAt: string,
): Record<string, unknown> {
  const current = asRecord(currentDomainData);
  return {
    ...current,
    [COMMUNICATION_PREFERENCES_BRANCH]: {
      ...asRecord(current[COMMUNICATION_PREFERENCES_BRANCH]),
      ...(answers.name ? { preferred_name: answers.name } : {}),
      ...(answers.tone ? ONBOARDING_TONE_STYLE[answers.tone] : {}),
      updated_at: savedAt,
    },
  };
}

export async function saveChatOnboardingPreferences(params: {
  userId: string;
  vaultKey: string | null;
  vaultOwnerToken: string | null;
  tone: ChatOnboardingTone;
  beforeEffect?: () => Promise<void>;
  mayPublish?: () => boolean;
}): Promise<boolean> {
  if (params.tone && !(params.tone in CHAT_ONBOARDING_TONE_LABEL)) return false;
  const savedAt = new Date().toISOString();
  let previous: OwnerStyleSettings = {};
  let settings: OwnerStyleSettings = {};
  const result = await PkmWriteCoordinator.saveMergedDomain({
    userId: params.userId,
    domain: CHAT_ONBOARDING_PKM_DOMAIN,
    vaultKey: params.vaultKey,
    vaultOwnerToken: params.vaultOwnerToken,
    beforeEffect: params.beforeEffect,
    mayPublish: params.mayPublish,
    confirmation: {
      confirmedByUser: true,
      surface: "chat",
      source: "one_chat_onboarding",
    },
    build: (context) => {
      const domainData = mergeCommunicationPreferences(
        context.currentDomainData,
        { name: null, tone: params.tone },
        savedAt,
      );
      previous = ownerStyleFromBranch(context.currentDomainData?.[COMMUNICATION_PREFERENCES_BRANCH]);
      settings = ownerStyleFromBranch(domainData[COMMUNICATION_PREFERENCES_BRANCH]);
      return { domainData, summary: { communication_preferences_updated: true } };
    },
  });
  if (result.success) {
    clearCoreAgentMarkdownCache(params.userId);
    clearAgentPkmContext(params.userId, { preserveMarkdown: true });
    const { userId, vaultKey, vaultOwnerToken } = params;
    if (vaultKey && vaultOwnerToken) {
      void projectStyleSettingsToFile({ userId, vaultKey, vaultOwnerToken, settings, previous });
    }
  }
  return result.success;
}
