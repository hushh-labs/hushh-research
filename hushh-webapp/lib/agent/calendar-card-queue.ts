// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

/**
 * Calendar cards one message asked for, one on screen at a time. The rest wait inside the card
 * that is showing, so whatever clears the card clears them too, and answering it brings the next.
 */
export type CalendarCard = {
  delegateAgentId: string;
  sourceAssistantMessageId?: string;
  directive: { payload: Record<string, unknown> };
};

/** Where the card on screen stands among the ones asked for. */
export type CalendarCardPlace = { at: number; of: number };

export type Queued<T extends CalendarCard> = T & { queue?: CalendarCardPlace & { rest: T[] } };

const idOf = (card: CalendarCard) => String(card.directive.payload.proposalId ?? "");

export const isCalendarReview = (card: CalendarCard | null | undefined): boolean =>
  card?.delegateAgentId === "agent_calendar" && card.directive.payload.type === "calendar.execute_proposal";

function isInvitation(card: CalendarCard): boolean {
  return card.delegateAgentId === "agent_calendar" && card.directive.payload.type === "calendar.invitations";
}

/** An invitation arriving second must not replace another review from this same turn. */
export function queueCalendarInvitation<T extends CalendarCard>(current: Queued<T> | null, invitation: T): Queued<T> | null {
  if (!current || current.sourceAssistantMessageId !== invitation.sourceAssistantMessageId) return invitation;
  return show([...chain(current).filter(isCalendarReview), invitation]);
}

function chain<T extends CalendarCard>(card: Queued<T> | null): T[] {
  if (!card || !(isCalendarReview(card) || isInvitation(card))) return [];
  const { queue, ...first } = card;
  return [first as unknown as T, ...(queue?.rest ?? [])];
}

function show<T extends CalendarCard>(cards: T[], at = 1): Queued<T> | null {
  const [first, ...rest] = cards;
  if (!first) return null;
  return at + rest.length > 1 ? { ...first, queue: { at, of: at + rest.length, rest } } : { ...first };
}

/** Every change of this result that needs an answer, in the order the server lists them. */
export function calendarCardsToReview(
  payload: Record<string, unknown>,
  runs: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const running = new Set(runs.map((run) => run.proposalId));
  const rows = [payload, ...(Array.isArray(payload.also) ? payload.also : [])]
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row));
  return rows.filter((row, at) => row.type === "calendar.execute_proposal" && !running.has(row.proposalId) &&
    rows.findIndex((other) => other.proposalId === row.proposalId) === at);
}

/** Only the ids of cards the server still holds open. Null when it does not say. */
export function openCalendarReviews(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : null;
}

/** The new cards, then the earlier ones the server still holds open. */
export function queueCalendarCards<T extends CalendarCard>(
  current: Queued<T> | null,
  cards: T[],
  stillOpen: readonly string[],
): Queued<T> | null {
  const fresh = new Set(cards.map(idOf));
  const earlier = chain(current).filter((card) => isInvitation(card)
    ? (!cards.length || card.sourceAssistantMessageId === cards[0]?.sourceAssistantMessageId)
    : stillOpen.includes(idOf(card)) && !fresh.has(idOf(card)));
  return show([...cards, ...earlier]);
}

/** What to show once this card is answered: the next one, or nothing. */
export function afterCalendarCard<T extends CalendarCard>(current: Queued<T> | null, proposalId?: string): Queued<T> | null {
  const cards = chain(current);
  if (!current || !cards.length) return proposalId ? current : null;
  const answered = proposalId ?? idOf(current);
  const left = cards.filter((card) => idOf(card) !== answered);
  if (left.length === cards.length) return current;
  const at = current.queue?.at ?? 1;
  return show(left, idOf(current) === answered ? at + 1 : at);
}
