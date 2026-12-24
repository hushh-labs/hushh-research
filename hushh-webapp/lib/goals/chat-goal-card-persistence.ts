"use client";

import type { GoalChatProposal } from "@/lib/goals/goal-plan-proposal";
import {
  canSealOwnerUiCache,
  readEncryptedOwnerUiRecord,
  writeEncryptedOwnerUiRecord,
} from "@/lib/storage/encrypted-owner-ui-cache";

export type PersistedGoalCardState = "prepared" | "confirmed" | "dismissed" | "expired";

export type PersistedChatGoalCard = {
  ownerId: string;
  conversationId: string;
  assistantId: string;
  draftId: string;
  proposal: GoalChatProposal;
  state: PersistedGoalCardState;
  receiptGoalId?: string;
  updatedAt: number;
};

const LEGACY_STORAGE_PREFIX = "hushh:one:chat-goal-cards:v1:";
const ENCRYPTED_NAMESPACE = "chat_goal_cards_v1";
const MAX_STORED_CARDS = 24;
const CARD_TTL_MS = 24 * 60 * 60 * 1000;

// Strictly in-memory plaintext working set; durable reload copies are sealed
// under the owner's unlocked vault key in encrypted-owner-ui-cache (AES-256-GCM).
const memoryByOwner = new Map<string, PersistedChatGoalCard[]>();

function legacyStorageKey(ownerId: string): string {
  return `${LEGACY_STORAGE_PREFIX}${ownerId}`;
}

function canUseSessionStorage(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.sessionStorage !== "undefined";
  } catch {
    return false;
  }
}

function removeLegacySessionKey(ownerId: string): void {
  if (!ownerId || !canUseSessionStorage()) return;
  try {
    window.sessionStorage.removeItem(legacyStorageKey(ownerId));
  } catch {
    // Ignore storage access errors.
  }
}

function sweepAllLegacySessionKeys(): void {
  if (!canUseSessionStorage()) return;
  try {
    const keysToDelete: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (key && key.startsWith(LEGACY_STORAGE_PREFIX)) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access errors.
  }
}

function isValidProposalShape(value: unknown): value is GoalChatProposal {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.plan && typeof record.plan === "object" && !Array.isArray(record.plan)) {
    return true;
  }
  if (
    record.workspace &&
    typeof record.workspace === "object" &&
    !Array.isArray(record.workspace)
  ) {
    return true;
  }
  if (
    record.clarification &&
    typeof record.clarification === "object" &&
    !Array.isArray(record.clarification)
  ) {
    return true;
  }
  if (Array.isArray(record.approaches) && record.approaches.length > 0) {
    return true;
  }
  return false;
}

function sanitizeCards(ownerId: string, parsed: unknown): PersistedChatGoalCard[] {
  if (!ownerId || !Array.isArray(parsed)) return [];
  const now = Date.now();
  return parsed
    .filter(
      (entry): entry is PersistedChatGoalCard =>
        Boolean(
          entry &&
            typeof entry === "object" &&
            !Array.isArray(entry) &&
            entry.ownerId === ownerId &&
            typeof entry.conversationId === "string" &&
            entry.conversationId.trim().length > 0 &&
            typeof entry.assistantId === "string" &&
            entry.assistantId.trim().length > 0 &&
            typeof entry.draftId === "string" &&
            entry.draftId.trim().length > 0 &&
            isValidProposalShape(entry.proposal) &&
            (entry.state === "prepared" ||
              entry.state === "confirmed" ||
              entry.state === "dismissed" ||
              entry.state === "expired") &&
            typeof entry.updatedAt === "number" &&
            Number.isFinite(entry.updatedAt) &&
            entry.updatedAt <= now + 60_000 &&
            now - entry.updatedAt <= CARD_TTL_MS,
        ),
    )
    .sort((left, right) => left.updatedAt - right.updatedAt)
    .slice(-MAX_STORED_CARDS);
}

function readAllMemory(ownerId: string): PersistedChatGoalCard[] {
  if (!ownerId) return [];
  const current = memoryByOwner.get(ownerId);
  if (!current) return [];
  const sanitized = sanitizeCards(ownerId, current);
  if (sanitized.length === 0) {
    memoryByOwner.delete(ownerId);
  } else {
    memoryByOwner.set(ownerId, sanitized);
  }
  return sanitized;
}

function writeAll(
  ownerId: string,
  cards: PersistedChatGoalCard[],
  vaultKey?: string | null,
): void {
  if (!ownerId) return;
  const trimmed = sanitizeCards(ownerId, cards);
  if (trimmed.length === 0) {
    memoryByOwner.delete(ownerId);
  } else {
    memoryByOwner.set(ownerId, trimmed);
  }
  removeLegacySessionKey(ownerId);
  if (vaultKey && canSealOwnerUiCache(vaultKey)) {
    void writeEncryptedOwnerUiRecord<PersistedChatGoalCard[]>({
      ownerId,
      vaultKey,
      namespace: ENCRYPTED_NAMESPACE,
      value: trimmed,
    }).catch(() => undefined);
  }
}

export function persistChatGoalCard(
  card: Omit<PersistedChatGoalCard, "updatedAt">,
  options?: { vaultKey?: string | null },
): void {
  if (!card.ownerId || !card.conversationId || !card.assistantId || !card.draftId) return;
  if (!isValidProposalShape(card.proposal)) return;
  const existing = readAllMemory(card.ownerId).filter(
    (entry) =>
      !(
        entry.conversationId === card.conversationId &&
        entry.assistantId === card.assistantId
      ),
  );
  existing.push({ ...card, updatedAt: Date.now() });
  writeAll(card.ownerId, existing, options?.vaultKey);
}

export function aliasPersistedChatGoalCardServerId(params: {
  ownerId: string;
  conversationId: string;
  assistantId: string;
  serverMessageId: string;
  vaultKey?: string | null;
}): void {
  if (
    !params.ownerId ||
    !params.conversationId ||
    !params.assistantId ||
    !params.serverMessageId ||
    params.assistantId === params.serverMessageId
  ) {
    return;
  }
  const existing = readAllMemory(params.ownerId);
  let changed = false;
  const next = existing.map((entry) => {
    if (
      entry.conversationId === params.conversationId &&
      entry.assistantId === params.assistantId
    ) {
      changed = true;
      return {
        ...entry,
        assistantId: params.serverMessageId,
        updatedAt: Date.now(),
      };
    }
    return entry;
  });
  if (changed) writeAll(params.ownerId, next, params.vaultKey);
}

export function updatePersistedChatGoalCardState(params: {
  ownerId: string;
  conversationId: string;
  assistantId: string;
  state: PersistedGoalCardState;
  receiptGoalId?: string;
  vaultKey?: string | null;
}): void {
  const existing = readAllMemory(params.ownerId);
  let changed = false;
  const next = existing.map((entry) => {
    if (
      entry.conversationId === params.conversationId &&
      entry.assistantId === params.assistantId
    ) {
      changed = true;
      return {
        ...entry,
        state: params.state,
        ...(params.receiptGoalId ? { receiptGoalId: params.receiptGoalId } : {}),
        updatedAt: Date.now(),
      };
    }
    return entry;
  });
  if (changed) writeAll(params.ownerId, next, params.vaultKey);
}

export function readPersistedChatGoalCards(
  ownerId: string,
  conversationId: string,
): PersistedChatGoalCard[] {
  if (!ownerId || !conversationId) return [];
  return readAllMemory(ownerId).filter((entry) => entry.conversationId === conversationId);
}

export async function readPersistedChatGoalCardsAsync(
  ownerId: string,
  conversationId: string,
  vaultKey?: string | null,
): Promise<PersistedChatGoalCard[]> {
  if (!ownerId || !conversationId) return [];
  const inMemory = readAllMemory(ownerId);
  if (inMemory.length > 0) {
    return inMemory.filter((entry) => entry.conversationId === conversationId);
  }
  if (!vaultKey || !canSealOwnerUiCache(vaultKey)) return [];
  try {
    const sealed = await readEncryptedOwnerUiRecord<PersistedChatGoalCard[]>({
      ownerId,
      vaultKey,
      namespace: ENCRYPTED_NAMESPACE,
    });
    if (!sealed?.value) return [];
    const hydrated = sanitizeCards(ownerId, sealed.value);
    if (hydrated.length > 0) {
      memoryByOwner.set(ownerId, hydrated);
    }
    return hydrated.filter((entry) => entry.conversationId === conversationId);
  } catch {
    return [];
  }
}

export function findLatestPreparedChatGoalCard(
  ownerId: string,
  conversationId: string,
  validAssistantIds?: ReadonlySet<string>,
): PersistedChatGoalCard | null {
  const cards = readPersistedChatGoalCards(ownerId, conversationId);
  return selectLatestPreparedCard(cards, validAssistantIds);
}

export async function findLatestPreparedChatGoalCardAsync(
  ownerId: string,
  conversationId: string,
  vaultKey: string | null | undefined,
  validAssistantIds?: ReadonlySet<string>,
): Promise<PersistedChatGoalCard | null> {
  if (!vaultKey || !canSealOwnerUiCache(vaultKey)) return null;
  if (validAssistantIds && validAssistantIds.size === 0) return null;
  const cards = await readPersistedChatGoalCardsAsync(ownerId, conversationId, vaultKey);
  return selectLatestPreparedCard(cards, validAssistantIds);
}

function selectLatestPreparedCard(
  cards: readonly PersistedChatGoalCard[],
  validAssistantIds?: ReadonlySet<string>,
): PersistedChatGoalCard | null {
  // Never bypass filtering when validAssistantIds is provided as an empty Set.
  if (validAssistantIds && validAssistantIds.size === 0) return null;
  for (let i = cards.length - 1; i >= 0; i -= 1) {
    const candidate = cards[i];
    if (!candidate || candidate.state !== "prepared") continue;
    if (validAssistantIds && !validAssistantIds.has(candidate.assistantId)) {
      continue;
    }
    return candidate;
  }
  return null;
}

export function clearPersistedChatGoalCardsForOwner(ownerId: string): void {
  if (!ownerId) return;
  memoryByOwner.delete(ownerId);
  removeLegacySessionKey(ownerId);
}

export function clearAllPersistedChatGoalCards(): void {
  memoryByOwner.clear();
  sweepAllLegacySessionKeys();
}
