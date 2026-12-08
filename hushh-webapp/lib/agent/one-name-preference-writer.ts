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
}: {
  userId: string;
  vaultKey: string | null;
  vaultOwnerToken: string | null;
  name: string;
  surface: "chat" | "web";
  isCurrent: () => boolean;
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
      if (displayName === null) delete domainData[ONE_NAME_BRANCH];
      else domainData[ONE_NAME_BRANCH] = { display_name: displayName };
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
