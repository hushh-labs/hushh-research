export type AgentWelcomePrompt = string;

type Snapshot = {
  statuses: Partial<Record<"gmail" | "calendar", string>>;
  readable: Partial<Record<"gmail" | "calendar", boolean>>;
};

/** No owner data or connector assumptions on a cold or locked start. */
export function starterPrompts(snapshot: Snapshot | null): readonly string[] {
  const ready = (key: "gmail" | "calendar") =>
    snapshot?.statuses[key] === "connected" && snapshot.readable[key] === true;
  return [
    ready("gmail") ? "Which emails need a reply?" : "Where can you help me?",
    ready("calendar") ? "What's on my calendar this week?" : "What do you remember about me?",
    "Who has access to my information right now?",
    "Set a goal",
  ];
}

// Onboarding owns its choices independently of the empty chat.
export function getWelcomePrompts(_index: 0): readonly string[] {
  return ["Where can you help me?", "Connect my mail", "Set a goal", "Share my location with family"];
}

/**
 * Curated Turn-1 prompts shown in Home Chat right after value-first onboarding.
 * Prioritizes grounded prompts matching what the owner connected, filled to 3
 * unique starters strictly from `ALL_WELCOME_PROMPTS`.
 */
export function getPostSetupCuratedPrompts(
  connectedIds: readonly string[],
): readonly AgentWelcomePrompt[] {
  const normalized = new Set(
    connectedIds.map((id) => id.trim().toLowerCase()).filter(Boolean),
  );
  const selected: AgentWelcomePrompt[] = [];
  const pushUnique = (prompt: AgentWelcomePrompt) => {
    if (!selected.includes(prompt) && selected.length < 3) {
      selected.push(prompt);
    }
  };

  if (normalized.has("gmail")) {
    pushUnique("Which emails need a reply?");
  }
  if (normalized.has("calendar")) {
    pushUnique("What's on my calendar this week?");
  }
  if (normalized.has("finance")) {
    pushUnique("Show my portfolio holdings and health score");
  }
  if (normalized.has("contacts")) {
    pushUnique("Who has access to my information right now?");
  }
  if (normalized.has("drive")) {
    pushUnique("What do you remember about me?");
  }

  const defaults: readonly AgentWelcomePrompt[] = [
    "Where can you help me?",
    "Connect my mail",
    "Set a goal",
    "Share my location with family",
  ];
  for (const fallback of defaults) {
    if (normalized.has("gmail") && fallback === "Connect my mail") continue;
    pushUnique(fallback);
  }
  return selected;
}

export const ALL_WELCOME_PROMPTS: readonly string[] = [...new Set([
  ...getWelcomePrompts(0), ...starterPrompts(null), ...getPostSetupCuratedPrompts(["gmail", "calendar", "finance"]),
])];
