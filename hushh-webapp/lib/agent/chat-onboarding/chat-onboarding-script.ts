/**
 * The authored script for One's 2-beat first conversation after setup.
 *
 * This is deterministic product copy (no model call on mount) paired with
 * rich A2UI onboarding cards:
 *   Beat 1 (`name`) -> what should the person call their private agent (`<= 16` chars)
 *   Beat 2 (`tone`) -> how should One talk with them (auto-saved immediately to encrypted memory / `style.md`)
 */
import { ROUTES } from "@/lib/navigation/routes";

export const CHAT_ONBOARDING_QUESTIONS = ["name", "tone"] as const;
export type ChatOnboardingQuestionId = (typeof CHAT_ONBOARDING_QUESTIONS)[number];
export type ChatOnboardingQuestionStatus = "pending" | "answered" | "skipped";

export const CHAT_ONBOARDING_FOCUS = [
  "location",
  "email",
  "calendar",
  "money",
  "advisor",
  "wallet",
  "consent",
  "memory",
  "messages",
] as const;
export type ChatOnboardingFocus = (typeof CHAT_ONBOARDING_FOCUS)[number];

export const CHAT_ONBOARDING_TONES = ["short_direct", "casual", "detailed"] as const;
export type ChatOnboardingTone = (typeof CHAT_ONBOARDING_TONES)[number];

/** Human label for a tone; also the card title and the saved preference wording. */
export const CHAT_ONBOARDING_TONE_LABEL: Record<ChatOnboardingTone, string> = {
  short_direct: "Short and direct",
  casual: "Warm and balanced",
  detailed: "Detailed and structured",
};

/** 1-line formatting preview subtitle shown on each Beat 2 style card. */
export const CHAT_ONBOARDING_TONE_PREVIEW: Record<ChatOnboardingTone, string> = {
  short_direct: "Bottom line first, crisp bullets, zero fluff.",
  casual: "Natural, conversational, and easy to scan.",
  detailed: "Clear headings, tables, and thorough reasoning.",
};

const FOCUS_LABEL: Record<ChatOnboardingFocus, string> = {
  email: "Mail",
  calendar: "Calendar",
  money: "Finance",
  memory: "Memory",
  location: "Location",
  advisor: "Advisor",
  wallet: "Wallet",
  consent: "Consent",
  messages: "Messages",
};

/** Compatibility-retained connect action definitions for legacy focus helpers. */
export type ChatOnboardingConnectAction =
  | { kind: "connector"; provider: "gmail" | "calendar"; label: string }
  | { kind: "route"; href: string; label: string };

export type ChatOnboardingFocusPlan = {
  focus: ChatOnboardingFocus | "chat";
  explanation: string;
  action: ChatOnboardingConnectAction | null;
};

export const CHAT_ONBOARDING_FOCUS_PLAN: Record<ChatOnboardingFocus | "chat", ChatOnboardingFocusPlan> = {
  email: {
    focus: "email",
    explanation:
      "Once Gmail is connected, I can find the emails that need a reply and catch you up on a thread. I read first. Anything I draft stays with you, and I never send without your go-ahead.",
    action: { kind: "connector", provider: "gmail", label: "Connect Gmail" },
  },
  calendar: {
    focus: "calendar",
    explanation:
      "Once Google Calendar is connected, I can walk you through your week and find free time. I start with read-only access, and I ask before I add or change anything.",
    action: { kind: "connector", provider: "calendar", label: "Connect Calendar" },
  },
  money: {
    focus: "money",
    explanation:
      "Link a bank or import a statement, and I can answer questions about your accounts and holdings. Your financial records stay encrypted in your vault.",
    action: { kind: "route", href: ROUTES.KAI_PORTFOLIO_SOURCES, label: "Add accounts" },
  },
  memory: {
    focus: "memory",
    explanation:
      "Tell me what matters to you and I will keep it in your encrypted memory. You can see, edit, and delete everything I remember.",
    action: { kind: "route", href: ROUTES.PKM, label: "Open Memory" },
  },
  location: {
    focus: "location",
    explanation:
      "Set up location and I can help with places near you. You choose who can see where you are, and for how long.",
    action: { kind: "route", href: ROUTES.ONE_SETUP_LOCATION, label: "Set up location" },
  },
  advisor: {
    focus: "advisor",
    explanation: "Open Advisor to set up your advisor profile and review requests.",
    action: { kind: "route", href: ROUTES.RIA_ONBOARDING, label: "Open Advisor" },
  },
  wallet: {
    focus: "wallet",
    explanation: "Open Wallet to manage the items in your private vault.",
    action: { kind: "route", href: ROUTES.ONE_WALLET, label: "Open Wallet" },
  },
  consent: {
    focus: "consent",
    explanation: "Review who can access what you share. You can change or revoke access.",
    action: { kind: "route", href: ROUTES.CONSENTS, label: "Open Consent" },
  },
  messages: {
    focus: "messages",
    explanation: "Open Messages to talk with your connections and Circles.",
    action: { kind: "route", href: ROUTES.ONE_MESSAGES, label: "Open Messages" },
  },
  chat: {
    focus: "chat",
    explanation: "Sounds good. Ask me anything, whenever you like.",
    action: null,
  },
};

export const ONE_NAME_SUGGESTIONS = {
  name_one: "One",
  name_jack: "Jack",
  name_max: "Max",
} as const;

export type ChatOnboardingChipId =
  | keyof typeof ONE_NAME_SUGGESTIONS
  | "name_other"
  | `focus_${ChatOnboardingFocus | "chat"}`
  | `tone_${ChatOnboardingTone}`
  | "skip"
  | "continue_after_focus"
  | "save"
  | "dont_save"
  | "retry_save";

export type ChatOnboardingChip = {
  id: ChatOnboardingChipId;
  label: string;
  subtitle?: string;
};

export const CHAT_ONBOARDING_SKIP_LABEL = "Skip";
export const CHAT_ONBOARDING_SKIP_HELP: Record<ChatOnboardingQuestionId, string> = {
  name: "You can rename your private agent anytime.",
  tone: "Auto-saves to your encrypted style.md. You can adjust this anytime in Memory.",
};

export function suggestedOneName(id: ChatOnboardingChipId): string | undefined {
  return Object.hasOwn(ONE_NAME_SUGGESTIONS, id)
    ? ONE_NAME_SUGGESTIONS[id as keyof typeof ONE_NAME_SUGGESTIONS]
    : undefined;
}

export function nameChips(): ChatOnboardingChip[] {
  return [
    ...Object.entries(ONE_NAME_SUGGESTIONS).map(([id, label]) => ({
      id: id as keyof typeof ONE_NAME_SUGGESTIONS,
      label,
    })),
    { id: "name_other", label: "Custom name" },
    { id: "skip", label: CHAT_ONBOARDING_SKIP_LABEL },
  ];
}

export function focusChips(): ChatOnboardingChip[] {
  return [
    ...CHAT_ONBOARDING_FOCUS.map((focus) => ({
      id: `focus_${focus}` as const,
      label: FOCUS_LABEL[focus],
    })),
    { id: "skip", label: CHAT_ONBOARDING_SKIP_LABEL },
  ];
}

export function toneChips(): ChatOnboardingChip[] {
  return [
    ...CHAT_ONBOARDING_TONES.map((tone) => ({
      id: `tone_${tone}` as const,
      label: CHAT_ONBOARDING_TONE_LABEL[tone],
      subtitle: CHAT_ONBOARDING_TONE_PREVIEW[tone],
    })),
    { id: "skip", label: CHAT_ONBOARDING_SKIP_LABEL },
  ];
}

export function confirmChips(): ChatOnboardingChip[] {
  return [
    { id: "save", label: "Save to memory" },
    { id: "dont_save", label: "Not now" },
  ];
}

export function focusLabel(focus: ChatOnboardingFocus | "chat"): string {
  return focus === "chat" ? "Just chat" : FOCUS_LABEL[focus];
}

// ---------------------------------------------------------------------------
// Copy. Warm, concise, private-agent framing on hussh. Zero em/en dashes.
// ---------------------------------------------------------------------------

export const ONE_NAME_QUESTION = "What would you like to call me?";

export function welcomeText(displayName: string): string {
  const greeting =
    displayName && displayName !== "there" ? `Welcome, ${displayName}.` : "Welcome.";
  return `${greeting} I am One, your private agent on hussh. Two quick touches to make this space yours.`;
}

export function focusQuestionText(name: string | null, nameSkipped: boolean): string {
  const lead = name ? `You can call me ${name}.` : nameSkipped ? "No problem." : "";
  return [lead, "What should I help with first?"].filter(Boolean).join(" ");
}

export function toneQuestionText(name: string | null = null, nameSkipped = false): string {
  if (name) {
    return name === "One"
      ? "One it is. How should I talk with you?"
      : `You can call me ${name}. How should I talk with you?`;
  }
  if (nameSkipped) return "How should I talk with you?";
  return "How should I talk with you?";
}

export function resumeQuestionText(question: ChatOnboardingQuestionId): string {
  switch (question) {
    case "name":
      return "Welcome back. Two quick touches to make this space yours.";
    case "tone":
      return "Picking up where we left off. How should I talk with you?";
  }
}

export function confirmText(tone: ChatOnboardingTone): string {
  return `Saved ${CHAT_ONBOARDING_TONE_LABEL[tone].toLowerCase()} replies to your encrypted memory.`;
}

export const DONE_TEXT = "All set. I remember as we go, and you can edit anything in Memory.";
export const SAVED_TEXT = DONE_TEXT;
export const NOT_SAVED_TEXT = DONE_TEXT;
export const SAVE_FAILED_TEXT =
  "I could not save that just now. You can update your style anytime in Memory.";
