// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

/**
 * The one card the owner can answer in their own words, and what One read in their message.
 *
 * One reads the words on the server (`hushh_mcp/one_adk/card_answer.py`). This side never reads
 * them. It names the card before the turn, and checks the answer against that same card after.
 */

export const CARD_ANSWER_ACTION = "chat.answer_card";

export type WaitingCard = {
  cardId: string;
  actionId: string;
  /** Who or what the owner can pick, in the order shown. Names only. */
  options: string[];
  /** False when the card is sent or left as a whole. */
  canPickSome: boolean;
  /** False once another reply has come after the card. */
  fresh: boolean;
  /** Still the same card, in the same chat and vault session, and still answerable in words. */
  isCurrent: () => boolean;
  /** Runs what the buttons run. `more` means One is also doing the rest of the message. */
  answer: (approve: number[], decline: number[], more: boolean) => void;
};

export type CardAnswer = { activity?: string; cardId: string; approve: number[]; decline: number[]; more: boolean };

/** What the server is told about the card: no account id, reference or message text. */
export function waitingCardContext(card: WaitingCard) {
  return {
    card_id: card.cardId,
    action_id: card.actionId,
    options: card.options,
    can_pick_some: card.canPickSome,
    fresh: card.fresh,
  };
}

/** Words can only answer a card that was already on screen when they were sent, and not an old one. */
export function shownBefore(shownAtMs: number | undefined, typedAtMs: number, nowMs: number, windowMs: number): boolean {
  return shownAtMs !== undefined && shownAtMs < typedAtMs && nowMs - shownAtMs < windowMs;
}

function numbers(value: unknown): number[] | null {
  return Array.isArray(value) && value.every((item) => Number.isInteger(item) && item >= 1) ? value : null;
}

/** The answer in a server directive, or null for anything else. */
export function parseCardAnswer(payload: unknown): CardAnswer | null {
  const { actionId, slots } = (payload ?? {}) as { actionId?: unknown; slots?: Record<string, unknown> | null };
  if (actionId !== CARD_ANSWER_ACTION || !slots || typeof slots !== "object") return null;
  const approve = numbers(slots.approve);
  const decline = numbers(slots.decline);
  if (typeof slots.cardId !== "string" || !approve || !decline || typeof slots.more !== "boolean") return null;
  if (slots.activity !== undefined && typeof slots.activity !== "string") return null;
  return { activity: slots.activity, cardId: slots.cardId, approve, decline, more: slots.more };
}

/**
 * Acts on an answer only when it is for this card and the card is still waiting. Returns false
 * when nothing was done.
 */
export function applyCardAnswer(card: WaitingCard | null, answer: CardAnswer): boolean {
  if (!card?.fresh || answer.cardId !== card.cardId || (answer.activity !== undefined && answer.activity !== card.actionId)) return false;
  const picked = [...answer.approve, ...answer.decline];
  if (!picked.length || new Set(picked).size !== picked.length || picked.some((number) => number > card.options.length)) return false;
  if (!card.canPickSome && picked.length !== card.options.length) return false;
  if (!card.canPickSome && answer.approve.length && answer.decline.length) return false;
  if (!card.isCurrent()) return false;
  card.answer(answer.approve, answer.decline, answer.more);
  return true;
}

/** Who an app action card is about, for the actions that name one person or circle. */
export function cardRecipient(slots: Readonly<Record<string, unknown>> | null | undefined): string {
  for (const key of ["recipientName", "recipient_name", "circleName", "circle_name", "advisorName", "advisor_name", "person", "displayName"]) {
    const value = slots?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
