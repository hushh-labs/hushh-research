"use client";

import type { GoalChatProposal } from "@/lib/goals/goal-plan-proposal";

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

const STORAGE_PREFIX = "hushh:one:chat-goal-cards:v1:";
const MAX_STORED_CARDS = 24;
const CARD_TTL_MS = 24 * 60 * 60 * 1000;

function storageKey(ownerId: string): string {
  return `${STORAGE_PREFIX}${ownerId}`;
}

function canUseSessionStorage(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.sessionStorage !== "undefined";
  } catch {
    return false;
  }
}

function readAll(ownerId: string): PersistedChatGoalCard[] {
  if (!ownerId || !canUseSessionStorage()) return [];
  try {
    const raw = window.sessionStorage.getItem(storageKey(ownerId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed
      .filter((entry): entry is PersistedChatGoalCard =>
        Boolean(
          entry &&
            typeof entry === "object" &&
            entry.ownerId === ownerId &&
            typeof entry.conversationId === "string" &&
            typeof entry.assistantId === "string" &&
            typeof entry.draftId === "string" &&
            entry.proposal &&
            typeof entry.proposal === "object" &&
            (entry.state === "prepared" ||
              entry.state === "confirmed" ||
              entry.state === "dismissed" ||
              entry.state === "expired") &&
            typeof entry.updatedAt === "number" &&
            now - entry.updatedAt <= CARD_TTL_MS,
        ),
      )
      .slice(-MAX_STORED_CARDS);
  } catch {
    return [];
  }
}

function writeAll(ownerId: string, cards: PersistedChatGoalCard[]): void {
  if (!ownerId || !canUseSessionStorage()) return;
  try {
    const trimmed = cards
      .sort((left, right) => left.updatedAt - right.updatedAt)
      .slice(-MAX_STORED_CARDS);
    if (trimmed.length === 0) {
      window.sessionStorage.removeItem(storageKey(ownerId));
      return;
    }
    window.sessionStorage.setItem(storageKey(ownerId), JSON.stringify(trimmed));
  } catch {
    // Best-effort session persistence; never break chat on quota/privacy errors.
  }
}

export function persistChatGoalCard(card: Omit<PersistedChatGoalCard, "updatedAt">): void {
  const existing = readAll(card.ownerId).filter(
    (entry) =>
      !(
        entry.conversationId === card.conversationId &&
        entry.assistantId === card.assistantId
      ),
  );
  existing.push({ ...card, updatedAt: Date.now() });
  writeAll(card.ownerId, existing);
}

export function updatePersistedChatGoalCardState(params: {
  ownerId: string;
  conversationId: string;
  assistantId: string;
  state: PersistedGoalCardState;
  receiptGoalId?: string;
}): void {
  const existing = readAll(params.ownerId);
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
  if (changed) writeAll(params.ownerId, next);
}

export function readPersistedChatGoalCards(
  ownerId: string,
  conversationId: string,
): PersistedChatGoalCard[] {
  if (!ownerId || !conversationId) return [];
  return readAll(ownerId).filter((entry) => entry.conversationId === conversationId);
}

export function findLatestPreparedChatGoalCard(
  ownerId: string,
  conversationId: string,
  validAssistantIds?: ReadonlySet<string>,
): PersistedChatGoalCard | null {
  const cards = readPersistedChatGoalCards(ownerId, conversationId);
  for (let i = cards.length - 1; i >= 0; i -= 1) {
    const candidate = cards[i];
    if (!candidate || candidate.state !== "prepared") continue;
    if (validAssistantIds && validAssistantIds.size > 0 && !validAssistantIds.has(candidate.assistantId)) {
      continue;
    }
    return candidate;
  }
  return null;
}

export function clearPersistedChatGoalCardsForOwner(ownerId: string): void {
  if (!ownerId || !canUseSessionStorage()) return;
  try {
    window.sessionStorage.removeItem(storageKey(ownerId));
  } catch {
    // Ignore storage access errors.
  }
}
