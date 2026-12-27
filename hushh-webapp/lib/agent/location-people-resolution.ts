"use client";

import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { ApiService } from "@/lib/services/api-service";
import { ConnectionsService, type DirectoryPerson } from "@/lib/services/connections-service";

export type DirectoryPersonMatch = {
  query: string;
  userId: string;
  displayName: string;
  photoUrl?: string | null;
  maskedEmail?: string | null;
  maskedPhone?: string | null;
  mutualConnectionCount?: number | null;
  roleLabel?: string | null;
  relationship: DirectoryPerson["relationship"];
  /** Only a different spelling matched, so ask before treating this as the person. */
  similar?: true;
  /** More than one person has this name, so the owner chooses before anything is offered. */
  ambiguous?: true;
  /** What tells this person apart when someone else in the results has the same name. */
  detail?: string;
};

/** The name to show for a match, with its detail when the name alone is not enough. */
export function directoryPersonLabel(match: Pick<DirectoryPersonMatch, "displayName" | "detail">): string {
  return match.detail ? `${match.displayName} (${match.detail})` : match.displayName;
}

/**
 * One answer per named person, with the status names Calendar and Email use
 * (consent-protocol/hushh_mcp/one_adk/person_lookup.py). Connections are matched
 * before this runs, so only the outcomes of a directory search appear here.
 */
export type LocationPersonLookup = {
  name: string;
  status:
    | "discoverable_unconnected"
    | "ambiguous"
    | "similar_name_needs_clarification"
    | "not_found"
    | "search_unavailable_or_timeout";
  matches: DirectoryPersonMatch[];
};

export type ThreeTierResolutionResult = {
  people: LocationPersonLookup[];
  /** People found on Hussh in Connect -> Find people (Tier 2), every candidate included. */
  onHussh: DirectoryPersonMatch[];
  /**
   * People a completed search did not find (Tier 3, invite to One). A search leaves out
   * people who chose not to be found, so never tell the owner someone is not on Hussh.
   */
  notOnHussh: string[];
  /** Names Find people could not check. Never read as "not on Hussh". */
  unchecked: string[];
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

/**
 * The rule every chat surface uses to accept a name without asking (`is_same_name` in
 * person_lookup.py): each word is a word of the name, or shortens one by more than a
 * letter ("Rob" for "Robbie"). One letter apart ("Nali", "Nalia") is another name or a typo.
 */
function isSameName(query: string, candidate: string): boolean {
  const words = normalizeLookup(candidate).split(" ");
  const said = normalizeLookup(query).split(" ").filter(Boolean);
  return said.length > 0 && said.every((part) => words.includes(part) ||
    (part.length >= 3 && words.some((word) => word.startsWith(part) && word.length - part.length > 1)));
}

export function rememberDirectoryPerson(ownerId: string, match: DirectoryPersonMatch): void {
  if (!ownerId || !match.userId || !match.displayName.trim()) return;
  const map = readLearnedMap(ownerId);
  // One entry per person, so two people who share a name never replace each other.
  map.set(`id:${match.userId}`, match);
  writeLearnedMap(ownerId, map);
}

export function recallLearnedDirectoryPerson(
  ownerId: string | null | undefined,
  rawQuery: string,
): DirectoryPersonMatch | null {
  if (!ownerId) return null;
  const norm = normalizeLookup(rawQuery);
  if (!norm) return null;
  const people = new Map([...readLearnedMap(ownerId).values()].map((value) => [value.userId, value]));
  const full = [...people.values()].filter((value) => normalizeLookup(value.displayName) === norm);
  const known = full.length ? full : [...people.values()].filter((value) =>
    isSameName(norm, value.displayName) || normalizeLookup(value.query) === norm);
  // Two remembered people with this name is a question, never the first or the latest one.
  return known.length === 1 ? { ...known[0]!, query: formatPersonDisplayCase(rawQuery) } : null;
}

/** The same name under the shared rule; anything lower is only a similar spelling. */
const DEFINITE_SCORE = 0.85;
const CLOSE_SPELLING_SCORE = 0.8;
const SIMILAR_SCORE = 0.72;

/** Shared letters between two spellings, 0 to 1 (bounded Levenshtein ratio). */
function spellingRatio(left: string, right: string): number {
  const m = left.length;
  const n = right.length;
  if (!m || !n || Math.abs(m - n) > 4) return 0;
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i]![0] = i;
  for (let j = 0; j <= n; j += 1) dp[0]![j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
    }
  }
  return 1 - dp[m]![n]! / Math.max(m, n);
}

function similarityScore(query: string, candidate: string): number {
  const q = normalizeLookup(query);
  const c = normalizeLookup(candidate);
  if (!q || !c) return 0;
  if (c === q) return 1;
  if (isSameName(q, c)) return 0.92;
  const qCompact = q.replace(/\s+/g, "");
  const cCompact = c.replace(/\s+/g, "");
  if (cCompact === qCompact) return 0.95;
  // Close, but not the same name: always asked about.
  if (cCompact.startsWith(qCompact) || qCompact.startsWith(cCompact)) return CLOSE_SPELLING_SCORE;
  // The whole name ("Sharukh", "Sharu Khan"), or every said word against a word of it
  // ("Alexandor", "Alexander Reed"). However close, a spelling is only ever a question.
  const byWord = Math.min(...q.split(" ").map((said) =>
    Math.max(...c.split(" ").map((word) => spellingRatio(said, word)))));
  return Math.min(CLOSE_SPELLING_SCORE, Math.max(spellingRatio(qCompact, cCompact), byWord));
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

function detailOf(entry: DirectoryPerson): {
  photoUrl?: string | null;
  maskedEmail?: string | null;
  maskedPhone?: string | null;
  mutualConnectionCount?: number | null;
  roleLabel?: string | null;
  detail?: string;
} {
  const extended = entry as DirectoryPerson & {
    roleLabel?: string | null;
    profileHeadline?: string | null;
  };
  const mutual = entry.mutualConnectionCount ?? 0;
  const roleLabel = extended.roleLabel?.trim() || extended.profileHeadline?.trim() || null;
  const parts = [
    entry.maskedPhone?.trim() || null,
    entry.maskedEmail?.trim() || null,
    mutual > 0 ? `${mutual} mutual connection${mutual === 1 ? "" : "s"}` : null,
    roleLabel,
  ].filter(Boolean);
  const detail = parts.join(" · ");
  return {
    ...(entry.photoUrl ? { photoUrl: entry.photoUrl } : {}),
    ...(entry.maskedEmail ? { maskedEmail: entry.maskedEmail } : {}),
    ...(entry.maskedPhone ? { maskedPhone: entry.maskedPhone } : {}),
    ...(mutual > 0 ? { mutualConnectionCount: mutual } : {}),
    ...(roleLabel ? { roleLabel } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** Keep distinguishing details whenever multiple candidates or lookalikes appear. */
function tellApart(matches: DirectoryPersonMatch[]): DirectoryPersonMatch[] {
  const multipleCandidates = matches.length > 1;
  return matches.map((match) => {
    const { detail, ...person } = match;
    const sameName = matches.filter((other) =>
      normalizeLookup(other.displayName) === normalizeLookup(match.displayName));
    if (sameName.length < 2) {
      return multipleCandidates && detail ? { ...person, detail } : person;
    }
    const unique = detail && sameName.filter((other) => other.detail === detail).length === 1;
    const position = `${sameName.indexOf(match) + 1} of ${sameName.length}`;
    return { ...person, detail: unique ? detail : detail ? `${detail}, ${position}` : position };
  });
}

async function searchPerson(
  ownerId: string,
  idToken: string | null,
  name: string,
): Promise<LocationPersonLookup> {
  if (!idToken || typeof ConnectionsService?.searchDirectory !== "function") {
    return { name, status: "search_unavailable_or_timeout", matches: [] };
  }
  const found = new Map<string, { entry: DirectoryPerson; score: number }>();
  let failed = false;
  for (const probe of buildSearchProbes(name)) {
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
        const score = similarityScore(name, item.displayName);
        if (score >= SIMILAR_SCORE) found.set(item.userId, { entry: item, score });
      }
      if ([...found.values()].some(({ score }) => score >= DEFINITE_SCORE)) break;
    } catch {
      failed = true;
    }
  }
  const ranked = [...found.values()].sort((left, right) => right.score - left.score);
  // The full name as typed settles it; otherwise every definite match is a choice.
  const best = ranked.filter(({ score }) => score === 1);
  const definite = best.length ? best : ranked.filter(({ score }) => score >= DEFINITE_SCORE);
  const matches = (definite.length ? definite : ranked).map(({ entry }) => ({
    query: name,
    userId: entry.userId,
    displayName: (entry.displayName ?? name).trim(),
    relationship: entry.relationship,
    ...detailOf(entry),
    ...(definite.length ? {} : { similar: true as const }),
    ...(definite.length > 1 ? { ambiguous: true as const } : {}),
  }));
  const status = definite.length === 1
    ? "discoverable_unconnected"
    : definite.length > 1
      ? "ambiguous"
      : matches.length
        ? "similar_name_needs_clarification"
        : failed
          ? "search_unavailable_or_timeout"
          : "not_found";
  return { name, status, matches };
}

/**
 * Resolve unmatched location names against Connect -> Find people (Tier 2)
 * while separating off-platform names for One invites (Tier 3).
 * Never throws: a failed or skipped search is reported in `unchecked`.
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
  if (!uniqueNames.length) return { people: [], onHussh: [], notOnHussh: [], unchecked: [] };

  let idToken: string | null = null;
  try {
    if (typeof ApiService?.getFirebaseIdToken === "function") {
      idToken = (await ApiService.getFirebaseIdToken()) ?? null;
    }
  } catch {
    idToken = null;
  }

  const people: LocationPersonLookup[] = [];
  for (const name of uniqueNames) {
    // Only a live search may offer a request, never memory (Row 47): someone found earlier
    // can share this name with the person the owner has since chosen. A failed search
    // reports the name as unchecked and offers nobody.
    const person = await searchPerson(ownerId, idToken, name);
    if (person.status === "discoverable_unconnected" && person.matches[0]) {
      rememberDirectoryPerson(ownerId, person.matches[0]);
    }
    people.push(person);
  }

  const seen = new Set<string>();
  const named = (status: LocationPersonLookup["status"]) =>
    people.filter((person) => person.status === status).map((person) => person.name);
  return {
    people,
    onHussh: tellApart(people
      .flatMap((person) => person.matches)
      .filter((match) => !seen.has(match.userId) && seen.add(match.userId))),
    notOnHussh: named("not_found"),
    unchecked: named("search_unavailable_or_timeout"),
  };
}

/**
 * Who a connection request may be offered for, and who the owner has to pick first.
 * A person is certain when they are the only match for the name and spelled the same.
 */
export function directoryRequestTargets(
  matches: readonly DirectoryPersonMatch[],
  chosenIds: readonly string[],
): { connect: DirectoryPersonMatch[]; choose: DirectoryPersonMatch[] } {
  const connect: DirectoryPersonMatch[] = [];
  const choose: DirectoryPersonMatch[] = [];
  for (const match of matches) {
    const group = matches.filter((other) => other.query === match.query);
    const chosen = group.some((other) => chosenIds.includes(other.userId));
    const certain = group.length === 1 && !match.similar && !match.ambiguous;
    if (match.relationship !== "none") continue;
    if (certain || chosenIds.includes(match.userId)) connect.push(match);
    else if (!chosen) choose.push(match);
  }
  return { connect, choose };
}

function joinNames(names: string[], word: "and" | "or"): string {
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} ${word} ${names[names.length - 1]}`;
}

/** What the review may say about directory matches: certain, one of several, or only similar. */
export function directoryMatchNote(
  matches: readonly DirectoryPersonMatch[],
  nextStep: string,
): string {
  const byQuery = new Map<string, DirectoryPersonMatch[]>();
  for (const match of matches) {
    byQuery.set(match.query, [...(byQuery.get(match.query) ?? []), match]);
  }
  const certain: string[] = [];
  const questions: string[] = [];
  for (const [query, group] of byQuery) {
    const names = group.map(directoryPersonLabel);
    if (group.some((match) => match.similar)) {
      questions.push(`Did you mean ${joinNames(names, "or")} when you said ${query}?`);
    } else if (group.length > 1 || group.some((match) => match.ambiguous)) {
      questions.push(`More than one person on Hussh matches ${query}: ${joinNames(names, "and")}. Which one?`);
    } else {
      certain.push(...names);
    }
  }
  const settled = certain.length
    ? [`${certain.join(", ")} ${certain.length === 1 ? "is" : "are"} on Hussh${nextStep}`]
    : [];
  return [...settled, ...questions].join(" ");
}

export function uncheckedPeopleNote(names: readonly string[]): string {
  return names.length
    ? `I couldn’t check Hussh for ${joinNames([...names], "and")} just now. Try again in a moment.`
    : "";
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
