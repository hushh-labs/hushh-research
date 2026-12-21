"use client";

import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { ApiService } from "@/lib/services/api-service";
import { ConnectionsService, type DirectoryPerson } from "@/lib/services/connections-service";

export type DirectoryPersonMatch = {
  query: string;
  userId: string;
  displayName: string;
  relationship: DirectoryPerson["relationship"];
};

export type ThreeTierResolutionResult = {
  /** People found on Hussh in Connect -> Find people (Tier 2). */
  onHussh: DirectoryPersonMatch[];
  /** People not found in Connections or Find people (Tier 3 — invite to One). */
  notOnHussh: string[];
};

const LEARNED_PREFIX = "hussh:loc-people-learned:v1:";
const learnedMemoryByOwner = new Map<string, Map<string, DirectoryPersonMatch>>();

function normalizeLookup(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Preserve user casing or title-case all-lowercase names so replies never read "sharukh". */
export function formatPersonDisplayCase(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, " ");
  if (!cleaned) return "";
  if (cleaned === cleaned.toLowerCase()) {
    return cleaned
      .split(" ")
      .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
      .join(" ");
  }
  return cleaned;
}

function readLearnedMap(ownerId: string): Map<string, DirectoryPersonMatch> {
  const existing = learnedMemoryByOwner.get(ownerId);
  if (existing) return existing;
  const hydrated = new Map<string, DirectoryPersonMatch>();
  if (typeof window !== "undefined") {
    try {
      const raw = window.sessionStorage?.getItem(`${LEARNED_PREFIX}${ownerId}`);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, DirectoryPersonMatch>;
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            if (v && typeof v.userId === "string" && typeof v.displayName === "string") {
              hydrated.set(k, v);
            }
          }
        }
      }
    } catch {
      // Ignore storage access errors in restricted WebViews.
    }
  }
  learnedMemoryByOwner.set(ownerId, hydrated);
  return hydrated;
}

function writeLearnedMap(ownerId: string, map: Map<string, DirectoryPersonMatch>): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(
      `${LEARNED_PREFIX}${ownerId}`,
      JSON.stringify(Object.fromEntries(map.entries())),
    );
  } catch {
    // Ignore storage quota errors.
  }
}

export function rememberDirectoryPerson(ownerId: string, match: DirectoryPersonMatch): void {
  if (!ownerId || !match.userId || !match.displayName.trim()) return;
  const map = readLearnedMap(ownerId);
  const fullNorm = normalizeLookup(match.displayName);
  const queryNorm = normalizeLookup(match.query);
  const firstToken = fullNorm.split(" ")[0] ?? "";
  if (fullNorm) map.set(fullNorm, match);
  if (queryNorm) map.set(queryNorm, match);
  if (firstToken.length >= 3) map.set(firstToken, match);
  writeLearnedMap(ownerId, map);
}

export function recallLearnedDirectoryPerson(
  ownerId: string | null | undefined,
  rawQuery: string,
): DirectoryPersonMatch | null {
  if (!ownerId) return null;
  const norm = normalizeLookup(rawQuery);
  if (!norm) return null;
  const map = readLearnedMap(ownerId);
  const exact = map.get(norm);
  if (exact) return { ...exact, query: formatPersonDisplayCase(rawQuery) };
  for (const [, value] of map.entries()) {
    const candidate = normalizeLookup(value.displayName);
    if (
      candidate === norm ||
      candidate.startsWith(`${norm} `) ||
      candidate.split(" ").includes(norm) ||
      (norm.length >= 4 && candidate.startsWith(norm))
    ) {
      return { ...value, query: formatPersonDisplayCase(rawQuery) };
    }
  }
  return null;
}

function similarityScore(query: string, candidate: string): number {
  const q = normalizeLookup(query);
  const c = normalizeLookup(candidate);
  if (!q || !c) return 0;
  if (c === q) return 1;
  if (c.startsWith(`${q} `) || c.split(" ").includes(q)) return 0.92;
  const qCompact = q.replace(/\s+/g, "");
  const cCompact = c.replace(/\s+/g, "");
  if (cCompact === qCompact) return 0.95;
  if (cCompact.startsWith(qCompact) || qCompact.startsWith(cCompact)) return 0.85;
  // Bounded Levenshtein ratio for close spelling variants ("Sharukh" -> "Sharu Khan").
  const m = qCompact.length;
  const n = cCompact.length;
  if (Math.abs(m - n) > 4) return 0;
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i]![0] = i;
  for (let j = 0; j <= n; j += 1) dp[0]![j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = qCompact[i - 1] === cCompact[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
    }
  }
  const dist = dp[m]![n]!;
  const maxLen = Math.max(m, n);
  return Math.max(0, 1 - dist / maxLen);
}

function buildSearchProbes(rawQuery: string): string[] {
  const cleaned = rawQuery.trim().replace(/\s+/g, " ");
  if (!cleaned) return [];
  const probes = [cleaned];
  const firstWord = cleaned.split(" ")[0] ?? "";
  if (firstWord && firstWord.toLowerCase() !== cleaned.toLowerCase() && firstWord.length >= 3) {
    probes.push(firstWord);
  }
  // Prefix probe for phonetic/spacing variants such as "Sharukh" -> "Sharu" ("Sharu Khan").
  if (firstWord.length >= 5) {
    const stem = firstWord.slice(0, 5);
    if (!probes.some((p) => p.toLowerCase() === stem.toLowerCase())) {
      probes.push(stem);
    }
  }
  return probes;
}

/**
 * Resolve unmatched location names against Connect -> Find people (Tier 2)
 * while separating off-platform names for One invites (Tier 3).
 * Never throws: gracefully degrades to Tier 3 if Firebase token or directory is unavailable.
 */
export async function resolveUnconnectedLocationPeople(
  ownerId: string,
  rawNames: readonly string[],
): Promise<ThreeTierResolutionResult> {
  const uniqueNames = [...new Map(
    rawNames
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => [normalizeLookup(name), formatPersonDisplayCase(name)]),
  ).values()];
  if (!uniqueNames.length) return { onHussh: [], notOnHussh: [] };

  let idToken: string | null = null;
  try {
    if (typeof ApiService?.getFirebaseIdToken === "function") {
      idToken = (await ApiService.getFirebaseIdToken()) ?? null;
    }
  } catch {
    idToken = null;
  }

  const onHussh: DirectoryPersonMatch[] = [];
  const notOnHussh: string[] = [];
  const seenUserIds = new Set<string>();

  for (const displayQuery of uniqueNames) {
    // 1. Check in-conversation learned memory first (Row 47).
    const remembered = recallLearnedDirectoryPerson(ownerId, displayQuery);
    if (remembered && !seenUserIds.has(remembered.userId)) {
      seenUserIds.add(remembered.userId);
      onHussh.push(remembered);
      continue;
    }

    if (!idToken || typeof ConnectionsService?.searchDirectory !== "function") {
      notOnHussh.push(displayQuery);
      continue;
    }

    let bestMatch: { entry: DirectoryPerson; score: number } | null = null;
    for (const probe of buildSearchProbes(displayQuery)) {
      try {
        const page = await ConnectionsService.searchDirectory({
          idToken,
          query: probe,
          nameOnly: true,
          typedSearch: true,
          limit: 8,
        });
        for (const item of page.items ?? []) {
          if (!item.userId || item.userId === ownerId || !item.displayName?.trim()) continue;
          const score = similarityScore(displayQuery, item.displayName);
          if (score >= 0.72 && (!bestMatch || score > bestMatch.score)) {
            bestMatch = { entry: item, score };
          }
        }
        if (bestMatch && bestMatch.score >= 0.9) break;
      } catch {
        // Continue to next probe or gracefully treat as Tier 3.
      }
    }

    if (bestMatch && !seenUserIds.has(bestMatch.entry.userId)) {
      const match: DirectoryPersonMatch = {
        query: displayQuery,
        userId: bestMatch.entry.userId,
        displayName: (bestMatch.entry.displayName ?? displayQuery).trim(),
        relationship: bestMatch.entry.relationship,
      };
      seenUserIds.add(match.userId);
      rememberDirectoryPerson(ownerId, match);
      onHussh.push(match);
    } else if (!bestMatch) {
      notOnHussh.push(displayQuery);
    }
  }

  return { onHussh, notOnHussh };
}

/** Send a Connect friend/connection request directly from Chat without leaving the thread. */
export async function sendChatConnectionRequest(params: {
  ownerId: string;
  addresseeUserId: string;
  message?: string;
}): Promise<void> {
  const idToken = await ApiService.getFirebaseIdToken();
  if (!idToken) {
    throw new Error("Please sign in again before sending a connection request.");
  }
  await ConnectionsService.sendRequest({
    idToken,
    addresseeUserId: params.addresseeUserId,
    message: params.message,
  });
  CacheSyncService.onConnectionCapabilityMutated(params.ownerId);
}
