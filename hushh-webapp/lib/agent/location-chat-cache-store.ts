import type { OneLocationCircleSummary, OneLocationRecipient } from "@/lib/one-location/types";

export type LocationChatDirectorySnapshot = {
  circles: OneLocationCircleSummary[];
  recipients: OneLocationRecipient[];
  hasMoreRecipients: boolean;
  loadedAt: number;
};

const CACHE_TTL_MS = 30_000;
const MAX_DISMISSED_PROPOSALS_PER_USER = 100;
const SETTLED_STORAGE_PREFIX = "hussh:loc-settled:v1:";
const DISMISSED_STORAGE_PREFIX = "hussh:loc-dismissed:v1:";

export type LocationProposalSettlement = {
  title?: string;
  status: string;
  settledAt: number;
};

const directoryByUser = new Map<string, LocationChatDirectorySnapshot>();
const inflightByUser = new Map<string, Promise<LocationChatDirectorySnapshot>>();
const generationByUser = new Map<string, number>();
const dismissedProposalsByUser = new Map<string, Set<string>>();
const settledProposalsByUser = new Map<string, Map<string, LocationProposalSettlement>>();
let globalGeneration = 0;

// Detailed receipts belong in memory and encrypted chat history only.
function serializeSettledMarkers(map: Map<string, LocationProposalSettlement>): string {
  return JSON.stringify(
    Object.fromEntries(Array.from(map, ([id, { settledAt }]) => [id, { settledAt }])),
  );
}

function readSessionSettledMap(ownerId: string): Map<string, LocationProposalSettlement> {
  const existing = settledProposalsByUser.get(ownerId);
  if (existing) return existing;
  const hydrated = new Map<string, LocationProposalSettlement>();
  if (typeof window !== "undefined") {
    try {
      const storage = window.sessionStorage;
      const storageKey = `${SETTLED_STORAGE_PREFIX}${ownerId}`;
      const raw = storage?.getItem(storageKey);
      if (raw) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed).slice(-MAX_DISMISSED_PROPOSALS_PER_USER)) {
            if (key && Number.isSafeInteger(value?.settledAt) && value.settledAt >= 0) {
              hydrated.set(key, { status: "Location action completed.", settledAt: value.settledAt });
            }
          }
        }
        // Remove legacy plaintext before attempting a quota-limited replacement.
        const markers = serializeSettledMarkers(hydrated);
        if (raw !== markers) {
          storage.removeItem(storageKey);
          if (hydrated.size) storage.setItem(storageKey, markers);
        }
      }
    } catch {
      // sessionStorage may be unavailable in restricted WebViews.
    }
  }
  settledProposalsByUser.set(ownerId, hydrated);
  return hydrated;
}

function writeSessionSettledMap(ownerId: string, map: Map<string, LocationProposalSettlement>): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(
      `${SETTLED_STORAGE_PREFIX}${ownerId}`,
      serializeSettledMarkers(map),
    );
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export function markLocationProposalSettled(
  ownerId: string | null | undefined,
  proposalId: string | null | undefined,
  settlement: { title?: string; status: string },
): void {
  if (!ownerId || !proposalId || !settlement.status.trim()) return;
  const map = readSessionSettledMap(ownerId);
  map.set(proposalId, {
    title: settlement.title,
    status: settlement.status.trim(),
    settledAt: Date.now(),
  });
  if (map.size > MAX_DISMISSED_PROPOSALS_PER_USER) {
    const oldest = map.keys().next().value;
    if (typeof oldest === "string") map.delete(oldest);
  }
  writeSessionSettledMap(ownerId, map);
}

export function readLocationProposalSettlement(
  ownerId: string | null | undefined,
  proposalId: string | null | undefined,
): LocationProposalSettlement | null {
  if (!ownerId || !proposalId) return null;
  return readSessionSettledMap(ownerId).get(proposalId) ?? null;
}

export function isLocationProposalSettled(
  ownerId: string | null | undefined,
  proposalId: string | null | undefined,
): boolean {
  return readLocationProposalSettlement(ownerId, proposalId) !== null;
}

function readSessionDismissedSet(ownerId: string): Set<string> {
  const existing = dismissedProposalsByUser.get(ownerId);
  if (existing) return existing;
  const hydrated = new Set<string>();
  if (typeof window !== "undefined") {
    try {
      const raw = window.sessionStorage?.getItem(`${DISMISSED_STORAGE_PREFIX}${ownerId}`);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string" && item.trim()) hydrated.add(item);
          }
        }
      }
    } catch {
      // sessionStorage may be unavailable in restricted WebViews.
    }
  }
  dismissedProposalsByUser.set(ownerId, hydrated);
  return hydrated;
}

function writeSessionDismissedSet(ownerId: string, set: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(
      `${DISMISSED_STORAGE_PREFIX}${ownerId}`,
      JSON.stringify([...set.values()]),
    );
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export function markLocationProposalDismissed(
  ownerId: string | null | undefined,
  proposalId: string | null | undefined,
): void {
  if (!ownerId || !proposalId) return;
  const set = readSessionDismissedSet(ownerId);
  set.add(proposalId);
  if (set.size > MAX_DISMISSED_PROPOSALS_PER_USER) {
    const oldest = set.values().next().value;
    if (typeof oldest === "string") set.delete(oldest);
  }
  writeSessionDismissedSet(ownerId, set);
}

export function isLocationProposalDismissed(
  ownerId: string | null | undefined,
  proposalId: string | null | undefined,
): boolean {
  if (!ownerId || !proposalId) return false;
  return readSessionDismissedSet(ownerId).has(proposalId);
}

export function currentLocationChatDirectoryGeneration(ownerId: string): number {
  return globalGeneration + (generationByUser.get(ownerId) ?? 0);
}

export function invalidateLocationChatDirectory(ownerId: string | null | undefined): void {
  if (!ownerId) return;
  generationByUser.set(ownerId, (generationByUser.get(ownerId) ?? 0) + 1);
  directoryByUser.delete(ownerId);
  inflightByUser.delete(ownerId);
}

export function discardLocationChatDirectory(ownerId: string | null | undefined): void {
  if (!ownerId) return;
  generationByUser.set(ownerId, (generationByUser.get(ownerId) ?? 0) + 1);
  directoryByUser.delete(ownerId);
  inflightByUser.delete(ownerId);
  dismissedProposalsByUser.delete(ownerId);
  settledProposalsByUser.delete(ownerId);
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage?.removeItem(`${SETTLED_STORAGE_PREFIX}${ownerId}`);
      window.sessionStorage?.removeItem(`${DISMISSED_STORAGE_PREFIX}${ownerId}`);
    } catch {
      // Ignore storage errors.
    }
  }
}

export function discardAllLocationChatDirectories(): void {
  globalGeneration += 1;
  directoryByUser.clear();
  inflightByUser.clear();
  generationByUser.clear();
  if (typeof window !== "undefined") {
    try {
      // After a reload, owners may have session entries but no in-memory map.
      const storage = window.sessionStorage;
      for (let index = storage.length - 1; index >= 0; index -= 1) {
        const key = storage.key(index);
        if (key?.startsWith(SETTLED_STORAGE_PREFIX) || key?.startsWith(DISMISSED_STORAGE_PREFIX)) {
          storage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage errors.
    }
  }
  dismissedProposalsByUser.clear();
  settledProposalsByUser.clear();
}

export function peekLocationChatDirectory(
  ownerId: string | null | undefined,
): LocationChatDirectorySnapshot | null {
  if (!ownerId) return null;
  const cached = directoryByUser.get(ownerId);
  if (!cached) return null;
  if (Date.now() - cached.loadedAt > CACHE_TTL_MS) return null;
  return cached;
}

export function getInflightLocationChatDirectory(
  ownerId: string,
): Promise<LocationChatDirectorySnapshot> | undefined {
  return inflightByUser.get(ownerId);
}

export function setInflightLocationChatDirectory(
  ownerId: string,
  request: Promise<LocationChatDirectorySnapshot>,
): void {
  inflightByUser.set(ownerId, request);
}

export function clearInflightLocationChatDirectory(
  ownerId: string,
  request: Promise<LocationChatDirectorySnapshot>,
): void {
  if (inflightByUser.get(ownerId) === request) {
    inflightByUser.delete(ownerId);
  }
}

export function writeLocationChatDirectoryIfCurrent(
  ownerId: string,
  startedGeneration: number,
  snapshot: LocationChatDirectorySnapshot,
): void {
  if (currentLocationChatDirectoryGeneration(ownerId) === startedGeneration) {
    directoryByUser.set(ownerId, snapshot);
  }
}
