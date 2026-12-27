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

/** Every starter, connected or not. The daily tip picks from these. */
export const ALL_WELCOME_PROMPTS: readonly AgentWelcomePrompt[] = [...new Set([
  ...starterPrompts(null),
  ...starterPrompts({ statuses: { gmail: "connected", calendar: "connected" }, readable: { gmail: true, calendar: true } }),
])];
