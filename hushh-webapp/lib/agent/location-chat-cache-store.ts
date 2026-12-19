import type { OneLocationCircleSummary, OneLocationRecipient } from "@/lib/one-location/types";

export type LocationChatDirectorySnapshot = {
  circles: OneLocationCircleSummary[];
  recipients: OneLocationRecipient[];
  hasMoreRecipients: boolean;
  loadedAt: number;
};

const CACHE_TTL_MS = 30_000;
const MAX_DISMISSED_PROPOSALS_PER_USER = 100;

const directoryByUser = new Map<string, LocationChatDirectorySnapshot>();
const inflightByUser = new Map<string, Promise<LocationChatDirectorySnapshot>>();
const generationByUser = new Map<string, number>();
const dismissedProposalsByUser = new Map<string, Set<string>>();
let globalGeneration = 0;

export function markLocationProposalDismissed(
  ownerId: string | null | undefined,
  proposalId: string | null | undefined,
): void {
  if (!ownerId || !proposalId) return;
  let set = dismissedProposalsByUser.get(ownerId);
  if (!set) {
    set = new Set<string>();
    dismissedProposalsByUser.set(ownerId, set);
  }
  set.add(proposalId);
  if (set.size > MAX_DISMISSED_PROPOSALS_PER_USER) {
    const oldest = set.values().next().value;
    if (typeof oldest === "string") set.delete(oldest);
  }
}

export function isLocationProposalDismissed(
  ownerId: string | null | undefined,
  proposalId: string | null | undefined,
): boolean {
  if (!ownerId || !proposalId) return false;
  return dismissedProposalsByUser.get(ownerId)?.has(proposalId) ?? false;
}

export function currentLocationChatDirectoryGeneration(ownerId: string): number {
  return globalGeneration + (generationByUser.get(ownerId) ?? 0);
}

export function invalidateLocationChatDirectory(ownerId: string | null | undefined): void {
  if (!ownerId) return;
  directoryByUser.delete(ownerId);
}

export function discardLocationChatDirectory(ownerId: string | null | undefined): void {
  if (!ownerId) return;
  generationByUser.set(ownerId, (generationByUser.get(ownerId) ?? 0) + 1);
  directoryByUser.delete(ownerId);
  inflightByUser.delete(ownerId);
  dismissedProposalsByUser.delete(ownerId);
}

export function discardAllLocationChatDirectories(): void {
  globalGeneration += 1;
  directoryByUser.clear();
  inflightByUser.clear();
  generationByUser.clear();
  dismissedProposalsByUser.clear();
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
