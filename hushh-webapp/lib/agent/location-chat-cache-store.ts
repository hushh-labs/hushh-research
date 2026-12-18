import type { OneLocationCircleSummary, OneLocationRecipient } from "@/lib/one-location/types";

export type LocationChatDirectorySnapshot = {
  circles: OneLocationCircleSummary[];
  recipients: OneLocationRecipient[];
  hasMoreRecipients: boolean;
  loadedAt: number;
};

const CACHE_TTL_MS = 30_000;

const directoryByUser = new Map<string, LocationChatDirectorySnapshot>();
const inflightByUser = new Map<string, Promise<LocationChatDirectorySnapshot>>();
const generationByUser = new Map<string, number>();
let globalGeneration = 0;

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
}

export function discardAllLocationChatDirectories(): void {
  globalGeneration += 1;
  directoryByUser.clear();
  inflightByUser.clear();
  generationByUser.clear();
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
