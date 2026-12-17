import { containsSecretSpan } from "@/lib/pkm/secret-patterns";

export const ONE_NAME_DOMAIN = "identity";
export const ONE_NAME_BRANCH = "_private_agent_preferences";
export const ONE_NAME_MAX_LENGTH = 16;
export const DEFAULT_ONE_NAME = "One";

export function normalizeOneName(value: string): string | null {
  if (!/^[\p{L}\p{M}\p{N} .'’-]+$/u.test(value)) return null;
  const name = value.trim().replace(/\s+/g, " ");
  return name.length <= ONE_NAME_MAX_LENGTH && /\p{L}/u.test(name) &&
    !containsSecretSpan(name) ? name : null;
}

/**
 * A name typed into the main composer is a short answer, not a request. Past
 * this size or word count it is an ordinary message and goes to One as before.
 */
export const ONE_NAME_ANSWER_MAX_LENGTH = 16;
export const ONE_NAME_ANSWER_MAX_WORDS = 4;

/**
 * The name a person typed as the answer to "What would you like to call me?",
 * or null when the text cannot be a name (empty, too long, a sentence, or
 * punctuation). Case and spelling are kept exactly as typed: "sharuk jr" stays
 * "sharuk jr". Shares `normalizeOneName` with the saved name, so a name that
 * passes here always passes the writer.
 */
export function parseOneNameAnswer(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const name = normalizeOneName(trimmed);
  return name &&
    name.length <= ONE_NAME_ANSWER_MAX_LENGTH &&
    name.split(" ").length <= ONE_NAME_ANSWER_MAX_WORDS
    ? name
    : null;
}

// "call yourself Max", "call you Max", "rename yourself to Max", "change your
// name to Max". "call me X" is deliberately absent: it names the person, and the
// shipped update_display_name tool owns it.
const RENAME_ONE_PATTERNS = [
  /^(?:please\s+)?call\s+(?:yourself|you)\s+(.+?)[.!]?$/iu,
  /^(?:please\s+)?(?:rename\s+yourself|change\s+your\s+name)\s+to\s+(.+?)[.!]?$/iu,
] as const;

/** The name in an unambiguous request to rename the private agent, else null. */
export function parseOneRenameRequest(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length > 80) return null;
  for (const pattern of RENAME_ONE_PATTERNS) {
    const match = pattern.exec(trimmed);
    if (match?.[1]) return parseOneNameAnswer(match[1]);
  }
  return null;
}

export function oneNameFromIdentity(data: Record<string, unknown> | null | undefined): string | null {
  const preferences = data?.[ONE_NAME_BRANCH];
  if (!preferences || typeof preferences !== "object" || !("display_name" in preferences)) return null;
  const name = preferences.display_name;
  return typeof name === "string" ? normalizeOneName(name) : null;
}
