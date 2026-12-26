"use client";

import {
  DEFAULT_ONE_NAME,
  normalizeOneName,
  oneNameFromIdentity,
  ONE_NAME_BRANCH,
  ONE_NAME_DOMAIN,
} from "@/lib/agent/one-name-preference";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";

export async function saveOneName({
  userId,
  vaultKey,
  vaultOwnerToken,
  name,
  surface,
  isCurrent,
  firstChoice,
}: {
  userId: string;
  vaultKey: string | null;
  vaultOwnerToken: string | null;
  name: string;
  surface: "chat" | "web";
  isCurrent: () => boolean;
  firstChoice?: boolean;
}): Promise<boolean> {
  const normalized = normalizeOneName(name);
  if (!normalized) return false;
  const displayName = normalized === DEFAULT_ONE_NAME ? null : normalized;

  const result = await PkmWriteCoordinator.saveMergedDomain({
    userId,
    domain: ONE_NAME_DOMAIN,
    vaultKey,
    vaultOwnerToken,
    beforeEffect: async () => {
      if (!isCurrent()) throw new DOMException("Session changed", "AbortError");
    },
    mayPublish: isCurrent,
    confirmation: { confirmedByUser: true, surface, source: "one_agent_display_name" },
    build: ({ currentDomainData }) => {
      const domainData = { ...currentDomainData };
      if (oneNameFromIdentity(domainData) === displayName) return { domainData, summary: {}, unchanged: true };
      // A stale greeting cannot overwrite a newer rename on another device.
      if (firstChoice && oneNameFromIdentity(domainData)) throw new Error("Name already chosen");
      const current = domainData[ONE_NAME_BRANCH];
      const preferences: Record<string, unknown> =
        current && typeof current === "object" ? { ...current } : {};
      if (displayName === null) delete preferences.display_name;
      else preferences.display_name = displayName;
      if (Object.keys(preferences).length) domainData[ONE_NAME_BRANCH] = preferences;
      else delete domainData[ONE_NAME_BRANCH];
      return {
        domainData,
        summary: {},
        scopePath: ONE_NAME_BRANCH,
        mergeDecision: { merge_mode: "replace_domain" },
      };
    },
  });
  return result.success;
}
