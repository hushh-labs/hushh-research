/**
 * The reply reference a shared-path Draft click needs, prepared ahead and reused.
 *
 * A reference is a sealed pointer to one exact message that the server accepts for 15 minutes. It
 * is not used up by reading it, so preparing it when the owner reaches for the button (hover, focus
 * or the start of a tap) and reusing it for a few minutes costs nothing in safety and takes the
 * wait out of the click. Nothing is sent and nothing is written by preparing one.
 *
 * It is kept in memory only, for this owner and this mailbox, and is dropped whenever the vault
 * session changes. The server's own lifetime is never changed or relied on past a safe margin.
 */

import { prepareMailReply } from "@/lib/mail/mail-overview-client";
import type { Auth } from "@/lib/mail/mail-overview-client";
import { subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

type Prepared = Awaited<ReturnType<typeof prepareMailReply>>;
type Entry = { promise: Promise<Prepared>; usableUntil: number };

/** The longest a prepared reference is reused, however long the server would accept it. */
export const PREPARED_REPLY_REUSE_MS = 5 * 60_000;
/** A reference is not reused within this long of the server's own expiry. */
const SAFETY_MARGIN_SECONDS = 120;
const MAX_HELD = 8;
/** Preparing ahead is a convenience: it never has more than this many reads of Gmail going at once. */
const MAX_AHEAD = 2;

const held = new Map<string, Entry>();
const ahead = new Set<string>();
subscribeVaultSessionEpoch(() => {
  held.clear();
  ahead.clear();
});

export type PreparedReplyInput = Pick<Auth, "vaultOwnerToken" | "expectedAccount"> & {
  /** Whose reference this is. A reference prepared for one owner is never handed to another. */
  ownerKey: string;
  sourceId: string;
};

function keyOf(input: PreparedReplyInput): string {
  return JSON.stringify([input.ownerKey, input.expectedAccount ?? null, input.sourceId]);
}

/** The reference for this message: the one already prepared or under way, else a fresh one. */
export function prepareReply(input: PreparedReplyInput, now: number = Date.now()): Promise<Prepared> {
  const key = keyOf(input);
  const existing = held.get(key);
  if (existing && existing.usableUntil > now) return existing.promise;
  held.delete(key);
  const entry: Entry = {
    promise: prepareMailReply({
      vaultOwnerToken: input.vaultOwnerToken,
      expectedAccount: input.expectedAccount,
      sourceId: input.sourceId,
    }),
    usableUntil: now + PREPARED_REPLY_REUSE_MS,
  };
  held.set(key, entry);
  while (held.size > MAX_HELD) held.delete(held.keys().next().value as string);
  entry.promise.then(
    (value) => {
      const allowed = Math.max(0, value.reply.expiresInSeconds - SAFETY_MARGIN_SECONDS) * 1000;
      entry.usableUntil = Math.min(entry.usableUntil, Date.now() + allowed);
    },
    // A failure is never kept: the next click asks again.
    () => {
      if (held.get(key) === entry) held.delete(key);
    },
  );
  return entry.promise;
}

/** The owner is reaching for a Draft button: get its reference ready, quietly and within limits. */
export function prepareReplyAhead(input: PreparedReplyInput, now: number = Date.now()): void {
  const key = keyOf(input);
  const existing = held.get(key);
  if ((existing && existing.usableUntil > now) || ahead.has(key) || ahead.size >= MAX_AHEAD) return;
  ahead.add(key);
  prepareReply(input, now)
    .catch(() => undefined)
    .finally(() => ahead.delete(key));
}

/** Forget every prepared reference (sign-out, disconnect, another mailbox). */
export function forgetPreparedReplies(): void {
  held.clear();
  ahead.clear();
}
