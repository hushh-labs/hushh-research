import { containsSecretSpan } from "@/lib/pkm/secret-patterns";

export const ONE_NAME_DOMAIN = "identity";
export const ONE_NAME_BRANCH = "_private_agent_preferences";
export const ONE_NAME_MAX_LENGTH = 40;
export const DEFAULT_ONE_NAME = "One";

export function normalizeOneName(value: string): string | null {
  if (!/^[\p{L}\p{M}\p{N} .'’-]+$/u.test(value)) return null;
  const name = value.trim().replace(/\s+/g, " ");
  return name.length <= ONE_NAME_MAX_LENGTH && /\p{L}/u.test(name) &&
    !containsSecretSpan(name) ? name : null;
}

export function oneNameFromIdentity(data: Record<string, unknown> | null | undefined): string | null {
  const preferences = data?.[ONE_NAME_BRANCH];
  if (!preferences || typeof preferences !== "object" || !("display_name" in preferences)) return null;
  const name = preferences.display_name;
  return typeof name === "string" ? normalizeOneName(name) : null;
}
