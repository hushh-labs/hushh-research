/**
 * How an open screen checks a mailbox whose mail is read in groups (a brief that carries `pending`).
 * A mailbox read the old way uses none of this.
 */
import type { MailBrief } from "./mail-brief-client";

const SLOWEST_MS = 60_000;
/** Checks in a row that Gmail held back before the owner is told: waits of 1, 2, 4 up to 60 seconds. */
export const MAX_SLOW_CHECKS = 8;

/** Doubles from one second up to about a minute, with a random extra so devices do not return together. */
export function slowDownMs(attempt: number, random: () => number = Math.random): number {
  return Math.min(SLOWEST_MS, 1_000 * 2 ** (attempt - 1)) + Math.round(random() * 1_000);
}

function inPlace<T extends { id: string }>(shown: T[], fresh: T[]): T[] {
  const byId = new Map(fresh.map((item) => [item.id, item]));
  const kept = shown.flatMap((item) => byId.get(item.id) ?? []);
  const known = new Set(kept.map((item) => item.id));
  return [...kept, ...fresh.filter((item) => !known.has(item.id))];
}

/** The new results, with cards already on screen where they were and new ones after them. */
export function keepPlaces(shown: MailBrief | undefined, fresh: MailBrief): MailBrief {
  if (!shown) return fresh;
  return {
    ...fresh,
    attention: inPlace(shown.attention, fresh.attention),
    updates: inPlace(shown.updates, fresh.updates),
  };
}
