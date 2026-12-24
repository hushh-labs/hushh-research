/**
 * Which cards the owner already answered on this device, by opaque id only.
 *
 * Chat history knows a card was offered, not that it was used. This stops a finished card
 * from coming back after a reload. It never grants anything, and losing it only shows a
 * review again: goals, schedules and connection requests save once under the same id.
 */
const STORAGE_PREFIX = "hussh:chat-cards-answered:v1:";
const MAX_CARDS = 200;

function read(ownerId: string): string[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(STORAGE_PREFIX + ownerId) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function markChatCardAnswered(ownerId: string | null | undefined, cardId: string | null | undefined): void {
  if (!ownerId || !cardId || typeof window === "undefined") return;
  try {
    const answered = [...read(ownerId).filter(id => id !== cardId), cardId].slice(-MAX_CARDS);
    window.localStorage.setItem(STORAGE_PREFIX + ownerId, JSON.stringify(answered));
  } catch {
    // Storage can be off in a restricted WebView. The card is only shown again.
  }
}

export function isChatCardAnswered(ownerId: string | null | undefined, cardId: string): boolean {
  return Boolean(ownerId) && typeof window !== "undefined" && read(ownerId!).includes(cardId);
}
