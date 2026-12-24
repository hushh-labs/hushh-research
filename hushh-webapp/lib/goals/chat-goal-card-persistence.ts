"use client";

import type { GoalChatProposal } from "@/lib/goals/goal-plan-proposal";
import {
  canSealOwnerUiCache,
  deleteEncryptedOwnerUiRecords,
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
const ENCRYPTED_NAMESPACE_PREFIX = "chat_goal_cards_v1";
const MAX_STORED_CARDS = 24;
const CARD_TTL_MS = 24 * 60 * 60 * 1000;

// Strictly in-memory plaintext working set keyed by ownerId -> conversationId.
// Durable reload copies are sealed per conversation under the owner's unlocked
// vault key in encrypted-owner-ui-cache (AES-256-GCM) so writes in Conversation B
// after a reload can never clobber Conversation A's unhydrated cards.
const memoryByOwner = new Map<string, Map<string, PersistedChatGoalCard[]>>();
const ownerGeneration = new Map<string, number>();

function getOwnerGeneration(ownerId: string): number {
  return ownerGeneration.get(ownerId) ?? 0;
}

function bumpOwnerGeneration(ownerId: string): void {
  ownerGeneration.set(ownerId, getOwnerGeneration(ownerId) + 1);
}

function conversationNamespace(conversationId: string): string {
  return `${ENCRYPTED_NAMESPACE_PREFIX}:${conversationId}`;
}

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
  // Do not persist workspace offers (ChatSavedGoalsCard has no onSettled callback).
  if ("workspace" in record) return false;
  const hasTitle = typeof record.title === "string" && record.title.trim().length > 0;
  const hasOutcome = typeof record.outcome === "string";
  const hasValidTaskIds =
    record.taskIds === undefined ||
    (Array.isArray(record.taskIds) && record.taskIds.every((id) => typeof id === "string"));
  const hasValidSteps =
    record.steps === undefined ||
    (Array.isArray(record.steps) && record.steps.every((step) => typeof step === "string"));
  return hasTitle && hasOutcome && hasValidTaskIds && hasValidSteps;
}

function sanitizeCards(
  ownerId: string,
  conversationId: string,
  parsed: unknown,
): PersistedChatGoalCard[] {
  if (!ownerId || !conversationId || !Array.isArray(parsed)) return [];
  const now = Date.now();
  return parsed
    .filter(
      (entry): entry is PersistedChatGoalCard =>
        Boolean(
          entry &&
            typeof entry === "object" &&
            !Array.isArray(entry) &&
            entry.ownerId === ownerId &&
            entry.conversationId === conversationId &&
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

function getOwnerMap(ownerId: string): Map<string, PersistedChatGoalCard[]> {
  let ownerMap = memoryByOwner.get(ownerId);
  if (!ownerMap) {
    ownerMap = new Map<string, PersistedChatGoalCard[]>();
    memoryByOwner.set(ownerId, ownerMap);
  }
  return ownerMap;
}

function readConversationMemory(
  ownerId: string,
  conversationId: string,
): PersistedChatGoalCard[] {
  if (!ownerId || !conversationId) return [];
  const ownerMap = memoryByOwner.get(ownerId);
  const current = ownerMap?.get(conversationId);
  if (!ownerMap || !current) return [];
  const sanitized = sanitizeCards(ownerId, conversationId, current);
  if (sanitized.length === 0) {
    ownerMap.delete(conversationId);
    if (ownerMap.size === 0) memoryByOwner.delete(ownerId);
  } else {
    ownerMap.set(conversationId, sanitized);
  }
  return sanitized;
}

function writeConversation(
  ownerId: string,
  conversationId: string,
  cards: PersistedChatGoalCard[],
  vaultKey?: string | null,
): void {
  if (!ownerId || !conversationId) return;
  const trimmed = sanitizeCards(ownerId, conversationId, cards);
  if (trimmed.length === 0) {
    const ownerMap = memoryByOwner.get(ownerId);
    ownerMap?.delete(conversationId);
    if (ownerMap && ownerMap.size === 0) memoryByOwner.delete(ownerId);
  } else {
    getOwnerMap(ownerId).set(conversationId, trimmed);
  }
  removeLegacySessionKey(ownerId);
  if (vaultKey && canSealOwnerUiCache(vaultKey)) {
    void writeEncryptedOwnerUiRecord<PersistedChatGoalCard[]>({
      ownerId,
      vaultKey,
      namespace: conversationNamespace(conversationId),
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
  const existing = readConversationMemory(card.ownerId, card.conversationId).filter(
    (entry) => entry.assistantId !== card.assistantId && entry.draftId !== card.draftId,
  );
  existing.push({ ...card, updatedAt: Date.now() });
  writeConversation(card.ownerId, card.conversationId, existing, options?.vaultKey);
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
  const existing = readConversationMemory(params.ownerId, params.conversationId);
  let changed = false;
  const next = existing.map((entry) => {
    if (entry.assistantId === params.assistantId) {
      changed = true;
      return {
        ...entry,
        assistantId: params.serverMessageId,
        updatedAt: Date.now(),
      };
    }
    return entry;
  });
  if (changed) writeConversation(params.ownerId, params.conversationId, next, params.vaultKey);
}

export function updatePersistedChatGoalCardState(params: {
  ownerId: string;
  conversationId: string;
  assistantId: string;
  draftId?: string;
  state: PersistedGoalCardState;
  receiptGoalId?: string;
  vaultKey?: string | null;
}): void {
  if (!params.ownerId || !params.conversationId) return;
  const applyUpdate = (
    cards: PersistedChatGoalCard[],
  ): { next: PersistedChatGoalCard[]; changed: boolean } => {
    let changed = false;
    const next = cards.map((entry) => {
      const matchesDraft = Boolean(params.draftId && entry.draftId === params.draftId);
      const matchesAssistant = entry.assistantId === params.assistantId;
      if (matchesDraft || matchesAssistant) {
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
    return { next, changed };
  };
  const existing = readConversationMemory(params.ownerId, params.conversationId);
  if (existing.length > 0) {
    const { next, changed } = applyUpdate(existing);
    if (changed) writeConversation(params.ownerId, params.conversationId, next, params.vaultKey);
    return;
  }
  if (!params.vaultKey || !canSealOwnerUiCache(params.vaultKey)) return;
  const generation = getOwnerGeneration(params.ownerId);
  void readEncryptedOwnerUiRecord<PersistedChatGoalCard[]>({
    ownerId: params.ownerId,
    vaultKey: params.vaultKey,
    namespace: conversationNamespace(params.conversationId),
  })
    .then((sealed) => {
      if (getOwnerGeneration(params.ownerId) !== generation || !sealed?.value) return;
      const hydrated = sanitizeCards(params.ownerId, params.conversationId, sealed.value);
      const { next, changed } = applyUpdate(hydrated);
      if (changed) writeConversation(params.ownerId, params.conversationId, next, params.vaultKey);
    })
    .catch(() => undefined);
}

export function readPersistedChatGoalCards(
  ownerId: string,
  conversationId: string,
): PersistedChatGoalCard[] {
  return readConversationMemory(ownerId, conversationId);
}

export async function readPersistedChatGoalCardsAsync(
  ownerId: string,
  conversationId: string,
  vaultKey?: string | null,
): Promise<PersistedChatGoalCard[]> {
  if (!ownerId || !conversationId) return [];
  const inMemory = readConversationMemory(ownerId, conversationId);
  if (inMemory.length > 0) {
    return inMemory;
  }
  if (!vaultKey || !canSealOwnerUiCache(vaultKey)) return [];
  try {
    const sealed = await readEncryptedOwnerUiRecord<PersistedChatGoalCard[]>({
      ownerId,
      vaultKey,
      namespace: conversationNamespace(conversationId),
    });
    if (!sealed?.value) return [];
    const hydrated = sanitizeCards(ownerId, conversationId, sealed.value);
    if (hydrated.length > 0) {
      getOwnerMap(ownerId).set(conversationId, hydrated);
    }
    return hydrated;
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
  bumpOwnerGeneration(ownerId);
  memoryByOwner.delete(ownerId);
  removeLegacySessionKey(ownerId);
  void deleteEncryptedOwnerUiRecords(ownerId, `${ENCRYPTED_NAMESPACE_PREFIX}:`).catch(
    () => undefined,
  );
}

export function clearAllPersistedChatGoalCards(): void {
  for (const ownerId of new Set([...memoryByOwner.keys(), ...ownerGeneration.keys()])) {
    bumpOwnerGeneration(ownerId);
  }
  memoryByOwner.clear();
  sweepAllLegacySessionKeys();
  void deleteEncryptedOwnerUiRecords(undefined, `${ENCRYPTED_NAMESPACE_PREFIX}:`).catch(
    () => undefined,
  );
}

export function resetChatGoalCardMemoryForTests(): void {
  memoryByOwner.clear();
}
