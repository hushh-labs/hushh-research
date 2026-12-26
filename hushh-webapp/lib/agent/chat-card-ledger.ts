/**
 * Which cards the owner already answered, by opaque key only.
 *
 * The encrypted chat keeps the record. This copy answers at once and covers a chat that could
 * not save it. It never grants anything, and losing it only shows a review again: goals,
 * schedules and connection requests save once under the same id.
 */
const STORAGE_PREFIX = "hussh:chat-cards-answered:v1:";
const MAX_CARDS = 200;

/** Holds every answer this page knows, so blocked storage cannot bring a declined card back. */
const memory = new Map<string, Set<string>>();
const listeners = new Set<() => void>();
type Answered = (ownerId: string, cardId: string) => void;
const savers = new Set<Answered>();

function fnv1a(value: string, basis: number): string {
  let hash = basis;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** An id can name a provider or a person, so only this key is ever kept. */
export function keyOf(cardId: string): string {
  return fnv1a(cardId, 0x811c9dc5) + fnv1a(cardId, 0x050c5d1f);
}

function stored(ownerId: string): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(STORAGE_PREFIX + ownerId) ?? "[]");
    return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : [];
  } catch {
    // Storage can be off in a restricted WebView. Memory and the encrypted chat still know.
    return [];
  }
}

function remember(ownerId: string, key: string): void {
  const keys = memory.get(ownerId) ?? new Set<string>();
  memory.set(ownerId, keys.add(key));
}

export function markChatCardAnswered(ownerId: string | null | undefined, cardId: string | null | undefined): void {
  if (!ownerId || !cardId || typeof window === "undefined") return;
  if (isChatCardAnswered(ownerId, cardId)) return;
  const key = keyOf(cardId);
  remember(ownerId, key);
  try {
    window.localStorage.setItem(STORAGE_PREFIX + ownerId, JSON.stringify([...stored(ownerId), key].slice(-MAX_CARDS)));
  } catch {
    // Kept in memory above, and saved with the chat below.
  }
  for (const save of savers) save(ownerId, cardId);
  for (const listener of listeners) listener();
}

/** The answers the encrypted chat already holds. They are never sent back to it. */
export function rememberAnsweredChatCards(ownerId: string, cardIds: readonly string[]): void {
  if (typeof window === "undefined") return;
  // Future versions retire the row too, without interpreting their result.
  const normalized = cardIds.flatMap(id => {
    const match = /^(row\.[a-f0-9]{16})\.(.+)$/.exec(id);
    if (!match) return [id];
    return [id, match[1]!, ...(states.some(state => match[2] === `v1.${state}`) ? [] : [`${match[1]}.unknown`])];
  });
  const added = normalized.filter(id => !isChatCardAnswered(ownerId, id));
  for (const id of added) remember(ownerId, keyOf(id));
  if (added.length) for (const listener of listeners) listener();
}

export function isChatCardAnswered(ownerId: string | null | undefined, cardId: string): boolean {
  if (!ownerId || typeof window === "undefined") return false;
  const key = keyOf(cardId);
  return Boolean(memory.get(ownerId)?.has(key)) || stored(ownerId).includes(key);
}

export function subscribeChatCardLedger(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Called once for each new answer, so the open chat can save it. */
export function onChatCardAnswered(save: Answered): () => void {
  savers.add(save);
  return () => { savers.delete(save); };
}

/** Sign-out, Reset and deletion leave nothing behind for this owner. */
export function forgetChatCardLedger(ownerId: string): void {
  memory.delete(ownerId);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(STORAGE_PREFIX + ownerId);
    } catch {
      // Nothing was stored.
    }
  }
  for (const listener of listeners) listener();
}

/** Another owner signed in on this device. */
export function forgetOtherChatCardLedgers(ownerId: string): void {
  const others = new Set([...memory.keys()].filter(id => id !== ownerId));
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith(STORAGE_PREFIX) && key !== STORAGE_PREFIX + ownerId) others.add(key.slice(STORAGE_PREFIX.length));
    }
  } catch {
    // Nothing was stored.
  }
  others.forEach(forgetChatCardLedger);
}

const states = ["sent", "accepted", "rejected", "cancelled", "expired", "declined"] as const;
export type SavedOutcome = typeof states[number] | "unknown";

/** The directive fixes recipient order. Never key on a display name or sealed token. */
export function reviewRow(thread: string, id: string, index: number): string {
  return `row.${keyOf(JSON.stringify([thread, id, index]))}`;
}

export function saveOutcome(owner: string, row: string, kind: string) {
  if (!states.some(state => state === kind)) return;
  markChatCardAnswered(owner, `${row}.v1.${kind}`);
  // A version-neutral tombstone also survives device-only storage.
  remember(owner, keyOf(row));
}

export function outcome(owner: string, row: string): SavedOutcome | undefined {
  if (isChatCardAnswered(owner, `${row}.unknown`)) return "unknown";
  return states.find(state => isChatCardAnswered(owner, `${row}.v1.${state}`)) ??
    (isChatCardAnswered(owner, row) ? "unknown" : undefined);
}
