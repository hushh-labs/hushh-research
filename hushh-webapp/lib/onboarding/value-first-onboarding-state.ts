"use client";

/**
 * Memory-only pre-vault staging for One's 3-step value-first A2UI onboarding.
 *
 * Choices (agent name, conversation style, custom style note, and connected app
 * selections) stay strictly in process memory until the mandatory Vault Lock
 * boundary completes, then flush into encrypted memory (`identity._private_agent_preferences`
 * and `identity.communication_preferences`, backing `soul.md` and `style.md`).
 * Never persisted to plaintext localStorage or cookies.
 *
 * One exception, web only: the chosen agent name and the current step are kept
 * in this tab's sessionStorage for 30 minutes, so a full-page sign-in redirect
 * comes back to the same step. The style note, connected apps, tokens and keys
 * are never written there.
 */
import {
  DEFAULT_ONE_NAME,
  normalizeOneName,
} from "@/lib/agent/one-name-preference";
import {
  STYLE_NOTE_MAX,
  sanitizeStyleText,
  type OwnerStyleSettings,
} from "@/lib/agent/owner-style-settings";
import {
  getPostSetupCuratedPrompts,
  type AgentWelcomePrompt,
} from "@/lib/agent/agent-welcome-prompts";
import { isNativePlatform } from "@/lib/utils/session-storage";

/** In the order a person meets them. */
export type ValueFirstOnboardingStep = "name" | "connectors" | "style";

export type ValueFirstStylePreset =
  | "warm_balanced"
  | "direct_concise"
  | "deep_thorough"
  | "custom";

export type ValueFirstConnectorId =
  | "gmail"
  | "calendar"
  | "finance"
  | "contacts";

export const VALUE_FIRST_STYLE_LABELS: Record<ValueFirstStylePreset, string> = {
  warm_balanced: "Warm and balanced",
  direct_concise: "Direct and concise",
  deep_thorough: "Deep and thorough",
  custom: "Custom style",
};

export const VALUE_FIRST_STYLE_DESCRIPTIONS: Record<
  ValueFirstStylePreset,
  string
> = {
  warm_balanced: "Natural, friendly, and easy to scan.",
  direct_concise: "Bottom line first, crisp bullets, zero fluff.",
  deep_thorough: "Clear headings, tables, and full reasoning.",
  custom: "Write your own tone and formatting rules below.",
};

export interface ValueFirstOnboardingDraft {
  step: ValueFirstOnboardingStep;
  agentName: string;
  namePreset: "One" | "Jack" | "Max" | "custom";
  stylePreset: ValueFirstStylePreset;
  customStyleNote: string;
  selectedConnectors: ValueFirstConnectorId[];
  nameAnswered: boolean;
  styleAnswered: boolean;
}

const DEFAULT_DRAFT: ValueFirstOnboardingDraft = {
  step: "name",
  agentName: DEFAULT_ONE_NAME,
  namePreset: "One",
  stylePreset: "warm_balanced",
  customStyleNote: "",
  selectedConnectors: [],
  nameAnswered: false,
  styleAnswered: false,
};

const onboardingDrafts = new Map<string, ValueFirstOnboardingDraft>();
const postSetupStarterPrompts = new Map<string, readonly AgentWelcomePrompt[]>();

export const ONBOARDING_RESUME_STORAGE_KEY = "hushh_setup_resume_v1";
export const ONBOARDING_RESUME_TTL_MS = 30 * 60 * 1000;
const ONBOARDING_STEPS: readonly ValueFirstOnboardingStep[] = [
  "name",
  "connectors",
  "style",
];

interface OnboardingResumeRecord {
  ownerId: string;
  agentName: string;
  step: ValueFirstOnboardingStep;
  expiresAt: number;
}

/**
 * Null on native: sign-in there never reloads the app, and its session storage
 * falls back to localStorage, where setup values must not go.
 */
function resumeStorage(): Storage | null {
  if (typeof window === "undefined" || isNativePlatform()) return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function removeResumeRecord(): void {
  try {
    resumeStorage()?.removeItem(ONBOARDING_RESUME_STORAGE_KEY);
  } catch {
    // Blocked storage holds nothing to remove.
  }
}

function writeResumeRecord(
  ownerId: string,
  draft: ValueFirstOnboardingDraft,
): void {
  const record: OnboardingResumeRecord = {
    ownerId,
    agentName: draft.agentName,
    step: draft.step,
    expiresAt: Date.now() + ONBOARDING_RESUME_TTL_MS,
  };
  try {
    resumeStorage()?.setItem(
      ONBOARDING_RESUME_STORAGE_KEY,
      JSON.stringify(record),
    );
  } catch {
    // Without storage a full reload simply starts setup from the first step.
  }
}

/** Reads the record back, dropping one that is expired, malformed or not theirs. */
function readResumeRecord(ownerId: string): ValueFirstOnboardingDraft | null {
  try {
    const raw = resumeStorage()?.getItem(ONBOARDING_RESUME_STORAGE_KEY);
    if (!raw) return null;
    const record = JSON.parse(raw) as Partial<OnboardingResumeRecord> | null;
    const remaining = Number(record?.expiresAt) - Date.now();
    const step = ONBOARDING_STEPS.find((item) => item === record?.step);
    const resolved = resolveOnboardingAgentName(
      "custom",
      typeof record?.agentName === "string" ? record.agentName : "",
    );
    if (
      record?.ownerId === ownerId &&
      remaining > 0 &&
      remaining <= ONBOARDING_RESUME_TTL_MS &&
      step &&
      resolved.valid
    ) {
      return {
        ...DEFAULT_DRAFT,
        step,
        agentName: resolved.name,
        namePreset: resolved.preset,
        nameAnswered: resolved.name !== DEFAULT_ONE_NAME,
      };
    }
  } catch {
    // Fall through: an unreadable record is dropped below.
  }
  removeResumeRecord();
  return null;
}

function cloneDraft(draft: ValueFirstOnboardingDraft): ValueFirstOnboardingDraft {
  return {
    ...draft,
    selectedConnectors: [...draft.selectedConnectors],
  };
}

export function getValueFirstOnboardingDraft(
  userId: string | null | undefined,
): ValueFirstOnboardingDraft {
  if (!userId) return cloneDraft(DEFAULT_DRAFT);
  const existing = onboardingDrafts.get(userId) ?? readResumeRecord(userId);
  return cloneDraft(existing ?? DEFAULT_DRAFT);
}

export function updateValueFirstOnboardingDraft(
  userId: string | null | undefined,
  patch: Partial<ValueFirstOnboardingDraft>,
): ValueFirstOnboardingDraft {
  const current = getValueFirstOnboardingDraft(userId);
  const next: ValueFirstOnboardingDraft = {
    ...current,
    ...patch,
    selectedConnectors: patch.selectedConnectors
      ? [...new Set(patch.selectedConnectors)]
      : current.selectedConnectors,
  };
  if (userId) {
    onboardingDrafts.set(userId, cloneDraft(next));
    writeResumeRecord(userId, next);
  }
  return next;
}

export function clearValueFirstOnboardingDraft(
  userId: string | null | undefined,
): void {
  if (!userId) return;
  onboardingDrafts.delete(userId);
  removeResumeRecord();
}

export function resolveOnboardingAgentName(
  preset: string | undefined,
  customInput: string | undefined,
): { name: string; valid: boolean; preset: "One" | "Jack" | "Max" | "custom" } {
  const trimmedCustom = (customInput ?? "").trim();
  if (trimmedCustom) {
    const normalized = normalizeOneName(trimmedCustom);
    if (!normalized) {
      return { name: DEFAULT_ONE_NAME, valid: false, preset: "custom" };
    }
    const resolvedPreset =
      normalized === "One" || normalized === "Jack" || normalized === "Max"
        ? normalized
        : "custom";
    return { name: normalized, valid: true, preset: resolvedPreset };
  }
  if (preset === "Jack" || preset === "Max" || preset === "One") {
    return { name: preset, valid: true, preset };
  }
  if (preset === "custom") {
    return { name: DEFAULT_ONE_NAME, valid: false, preset: "custom" };
  }
  return { name: DEFAULT_ONE_NAME, valid: true, preset: "One" };
}

export function buildOwnerStyleFromOnboarding(
  draft: Pick<ValueFirstOnboardingDraft, "stylePreset" | "customStyleNote">,
): OwnerStyleSettings {
  const cleanCustomNote = sanitizeStyleText(draft.customStyleNote).slice(
    0,
    STYLE_NOTE_MAX,
  );

  switch (draft.stylePreset) {
    case "direct_concise":
      return {
        tone: "direct",
        length: "short",
        avoid_em_dashes: true,
        owner_style_note:
          cleanCustomNote ||
          "Bottom line first, crisp bullets, zero fluff. Skip filler openings and lead with actions.",
      };
    case "deep_thorough":
      return {
        tone: "executive",
        length: "detailed",
        avoid_em_dashes: true,
        owner_style_note:
          cleanCustomNote ||
          "Clear headings, scannable tables, and thorough step-by-step reasoning with labeled links.",
      };
    case "custom":
      return {
        tone: "warm",
        length: "balanced",
        avoid_em_dashes: true,
        ...(cleanCustomNote ? { owner_style_note: cleanCustomNote } : {}),
      };
    case "warm_balanced":
    default:
      return {
        tone: "warm",
        length: "balanced",
        avoid_em_dashes: true,
        owner_style_note:
          cleanCustomNote ||
          "Natural, conversational, and easy to scan with clear conclusions and helpful next steps.",
      };
  }
}

export function setPostSetupStarterPrompts(
  userId: string | null | undefined,
  connectedIds: readonly string[],
): readonly AgentWelcomePrompt[] {
  const curated = getPostSetupCuratedPrompts(connectedIds);
  if (userId) {
    postSetupStarterPrompts.set(userId, curated);
  }
  return curated;
}

export function readPostSetupStarterPrompts(
  userId: string | null | undefined,
): readonly AgentWelcomePrompt[] | null {
  if (!userId) return null;
  return postSetupStarterPrompts.get(userId) ?? null;
}

export function clearPostSetupStarterPrompts(
  userId: string | null | undefined,
): void {
  if (!userId) return;
  postSetupStarterPrompts.delete(userId);
}
