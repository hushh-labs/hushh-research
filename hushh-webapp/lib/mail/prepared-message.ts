/**
 * The email a card's "open" needs, read ahead and reused briefly.
 *
 * Opening a card reads one exact message from the owner's mailbox (a Gmail read, a round trip to the
 * server). When the owner reaches for the card (hover, focus or the start of a tap) the read starts
 * then, so the click finds it. Reading does not mark mail read, label it or complete anything, and
 * nothing is written by reading ahead.
 *
 * The message text is kept in memory only, for this vault session and this mailbox, for under a minute,
 * and is dropped whenever the vault session changes. A failure is never kept: the click asks again.
 */

import { openMailMessage, type Auth, type OpenedOverviewMessage } from "@/lib/mail/mail-overview-client";
import { subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

type Entry = { promise: Promise<OpenedOverviewMessage>; usableUntil: number };

/** The longest a read message is reused. A mailbox can change, so this is short on purpose. */
export const PREPARED_MESSAGE_REUSE_MS = 45_000;
const MAX_HELD = 8;
/** Reading ahead is a convenience: never more than this many reads of Gmail going at once. */
const MAX_AHEAD = 2;

const held = new Map<string, Entry>();
const ahead = new Set<string>();
subscribeVaultSessionEpoch(() => {
  held.clear();
  ahead.clear();
});

export type PreparedMessageInput = Pick<Auth, "vaultOwnerToken" | "expectedAccount"> & { sourceId: string };

/** Keyed by the vault session's own token, the mailbox and the message, so nobody else's read is ever reused. */
function keyOf(input: PreparedMessageInput): string {
  return JSON.stringify([input.vaultOwnerToken, input.expectedAccount ?? null, input.sourceId]);
}

/** Resolves with the work's answer, or rejects when this caller's own signal aborts; never cancels the work. */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", stop, { once: true });
    work.then(
      (value) => { signal.removeEventListener("abort", stop); resolve(value); },
      (error) => { signal.removeEventListener("abort", stop); reject(error); },
    );
  });
}

function start(input: PreparedMessageInput, now: number): Entry {
  const key = keyOf(input);
  // The shared read has no signal of its own: one caller leaving never cancels what another is waiting on.
  const entry: Entry = {
    promise: openMailMessage({
      vaultOwnerToken: input.vaultOwnerToken,
      expectedAccount: input.expectedAccount,
      sourceId: input.sourceId,
    }).then(({ message }) => message),
    usableUntil: now + PREPARED_MESSAGE_REUSE_MS,
  };
  held.set(key, entry);
  while (held.size > MAX_HELD) held.delete(held.keys().next().value as string);
  entry.promise.catch(() => {
    if (held.get(key) === entry) held.delete(key);
  });
  return entry;
}

/** The message for this card: the one already read or under way, else a fresh read. */
export function openPreparedMessage(
  input: PreparedMessageInput & { signal?: AbortSignal },
  now: number = Date.now(),
): Promise<OpenedOverviewMessage> {
  const existing = held.get(keyOf(input));
  const entry = existing && existing.usableUntil > now ? existing : start(input, now);
  return untilAborted(entry.promise, input.signal);
}

/** The owner is reaching for a card: read its email now, quietly and within limits. */
export function prepareMessageAhead(input: PreparedMessageInput, now: number = Date.now()): void {
  const key = keyOf(input);
  const existing = held.get(key);
  if ((existing && existing.usableUntil > now) || ahead.has(key) || ahead.size >= MAX_AHEAD) return;
  ahead.add(key);
  start(input, now).promise.catch(() => undefined).finally(() => ahead.delete(key));
}

/** Forget every message read ahead (sign-out, disconnect, another mailbox). */
export function forgetPreparedMessages(): void {
  held.clear();
  ahead.clear();
}
