/** Retiring a receipt turn's private answer from the chat. */
import type { NextAction } from "./follow-up-suggestions";
import { RECEIPT_SETUP_EXPERIENCE_TYPE } from "./mail-chat-experiences";

export const RECEIPT_ANSWER_REDACTED_TEXT = "Receipt analysis was shown for that turn. Ask again for a fresh analysis.";
export const RECEIPT_ANSWER_UNFINISHED_TEXT = "Receipt analysis ended before it was shown. Ask again.";
const PORTFOLIO_ANSWER_REDACTED_TEXT = "A private portfolio answer was shown for that turn. Ask again to read the portfolio.";
const PORTFOLIO_ANSWER_UNFINISHED_TEXT = "The portfolio read ended before it finished. Ask again.";
export const TURN_STOPPED_TEXT = "Stopped.";
/** A step that had already started cannot be pulled back, so Stop never claims it did nothing. */
export const TURN_STOPPED_STEP_UNCERTAIN_TEXT = "Stopped. The step that was running may have finished.";
export const TURN_DETACHED_STOPPED_TEXT = "Stopped before replying. Try again.";
/** Active unlocked session visibility window for private portfolio/receipt turns. */
export const RECEIPT_PRIVATE_SESSION_TTL_MS = 30 * 60 * 1000;

export function isReceiptPrivateVisible(
  scope: {
    ownerId?: string;
    vaultEpoch?: number;
    conversationId?: string | null;
    expiresAt?: number;
  },
  context: {
    ownerId?: string | null;
    isVaultUnlocked: boolean;
    hasVaultKey: boolean;
    vaultEpoch: number;
    conversationId: string | null;
    activeConversationIdRef?: string | null;
    nowMs?: number;
  },
): boolean {
  if (!context.isVaultUnlocked || !context.hasVaultKey) return false;
  if (!context.ownerId || scope.ownerId !== context.ownerId) return false;
  if (typeof scope.vaultEpoch === "number" && scope.vaultEpoch !== context.vaultEpoch) return false;
  const now = context.nowMs ?? Date.now();
  if (typeof scope.expiresAt === "number" && scope.expiresAt <= now) return false;
  const scopeConversationId = scope.conversationId || null;
  const stateConversationId = context.conversationId || null;
  const refConversationId = context.activeConversationIdRef || null;
  if (!scopeConversationId) return true;
  if (stateConversationId && scopeConversationId === stateConversationId) return true;
  if (refConversationId && scopeConversationId === refConversationId) return true;
  if (!stateConversationId && !refConversationId) return true;
  return false;
}
const STOPPED_TEXTS = new Set([
  TURN_STOPPED_TEXT,
  TURN_STOPPED_STEP_UNCERTAIN_TEXT,
  TURN_DETACHED_STOPPED_TEXT,
  "Agent turn canceled.",
]);
/** What a stopped reply says: its partial text, and whether the running step may have finished. */
export function stoppedReplyText(text: string, stepMayHaveFinished?: boolean): string {
  if (!stepMayHaveFinished) return text || TURN_STOPPED_TEXT;
  return text && !STOPPED_TEXTS.has(text)
    ? `${text}\n\n${TURN_STOPPED_STEP_UNCERTAIN_TEXT}`
    : TURN_STOPPED_STEP_UNCERTAIN_TEXT;
}
const RECEIPT_SETUP_ID = ":receipt-setup";

type Entry = { id: string; experience: unknown };
type ReceiptTurnMessage = {
  text: string;
  status?: "streaming" | "done" | "error";
  errorNotice?: string;
  receiptRedacted?: boolean;
  structuredExperience?: unknown;
  structuredExperiences?: Entry[];
  streamEvents?: unknown[];
  sources?: unknown[];
  followUps?: NextAction[];
  receiptPrivate?: { ownerId?: string; kind?: "portfolio" | "account" };
};

/** The receipt sync state a setup card shows, or null for the Connect Gmail card and other cards. */
function setupState(entry: Entry): string | null {
  const experience = entry.experience as { type?: unknown; state?: unknown } | null;
  return experience?.type === RECEIPT_SETUP_EXPERIENCE_TYPE && typeof experience.state === "string" ? experience.state : null;
}

/** A stopped or canceled turn drops a "Syncing receipts…" card that will never finish. */
export function withoutSyncingReceiptCard<E extends Entry>(entries: readonly E[] | undefined): E[] {
  return (entries ?? []).filter(entry => !entry.id.endsWith(RECEIPT_SETUP_ID) || setupState(entry) !== "syncing");
}

/**
 * Strips the private content of a receipt turn and keeps its setup card (it
 * holds no receipt values). Only a finished turn that answered from receipt
 * values says the analysis "was shown": a failed turn keeps its error (its error
 * text replaces a partial answer), a stopped one keeps "Stopped.", and a turn
 * still running, or one whose receipts were unavailable, says it ended first.
 * Status never changes here; see retireReceiptAnswer for the stored form.
 */
export function redactReceiptAnswer<T extends ReceiptTurnMessage>(message: T): T {
  const cards = withoutSyncingReceiptCard(message.structuredExperiences).filter(entry => entry.id.endsWith(RECEIPT_SETUP_ID));
  const unavailable = cards.some(entry => setupState(entry) === "sync_required" || setupState(entry) === null);
  const portfolio = message.receiptPrivate?.kind === "portfolio";
  const account = message.receiptPrivate?.kind === "account";
  // Owner-encrypted Private Pod portfolio answers stay readable across reload and
  // chat switches once finished (raw tool payloads remain redacted server-side).
  if (
    portfolio &&
    message.status === "done" &&
    !unavailable &&
    !STOPPED_TEXTS.has(message.text) &&
    Boolean(message.text?.trim())
  ) {
    return {
      ...message,
      receiptRedacted: false,
      errorNotice: undefined,
      structuredExperiences: withoutSyncingReceiptCard(message.structuredExperiences),
      streamEvents: [],
    };
  }
  const completedText = account ? "A private account answer was shown for that turn. Ask again to read your account." : portfolio ? PORTFOLIO_ANSWER_REDACTED_TEXT : RECEIPT_ANSWER_REDACTED_TEXT;
  const unfinishedText = account ? "The account read ended before it finished. Ask again." : portfolio ? PORTFOLIO_ANSWER_UNFINISHED_TEXT : RECEIPT_ANSWER_UNFINISHED_TEXT;
  const text = message.status === "error" ? message.errorNotice ?? (account || portfolio ? unfinishedText : message.text)
    : message.status === "done" && STOPPED_TEXTS.has(message.text) ? message.text
      : message.status === "done" && !unavailable ? completedText : unfinishedText;
  return {
    ...message, text, receiptRedacted: true, errorNotice: undefined,
    structuredExperience: null, structuredExperiences: cards, streamEvents: [], sources: [], followUps: [],
  };
}

/**
 * The stored form of a retired receipt answer. A redacted message takes no
 * later updates, so a turn still running is settled now; otherwise it would
 * stream forever with its timer running and its real outcome never shown.
 */
export function retireReceiptAnswer<T extends ReceiptTurnMessage>(message: T): T {
  return { ...redactReceiptAnswer(message), receiptPrivate: undefined, status: message.status === "streaming" ? "done" : message.status };
}
