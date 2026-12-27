/**
 * Conversations read a moment ago, or while the owner was reaching for one, so opening it finds it here.
 *
 * They are kept in memory only, for under a minute, and are dropped when the vault session or the
 * mailbox connection changes, when mail is sent or changed, and when a check finishes. A failure is
 * never kept: opening asks again.
 */
import type { MailConversationPage } from "@/lib/services/mail-followups-service";
import { PRIVATE_MAIL_GRANTS_CHANGED } from "@/lib/services/private-google-connections";
import { subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

type Held = { work: Promise<MailConversationPage>; here: boolean; until: number };

const REUSE_MS = 45_000;
const MAX_HELD = 8;
/** Reading ahead is a convenience: never more than this many reads at once. */
const MAX_AHEAD = 2;

const held = new Map<string, Held>();
const ahead = new Set<Held>();

export function forgetConversations(): void {
  held.clear();
  ahead.clear();
}
subscribeVaultSessionEpoch(forgetConversations);
if (typeof window !== "undefined") window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, forgetConversations);

/** The conversation already here or on its way, else the one this read brings. */
export function heldConversation(key: string, read: () => Promise<MailConversationPage>): Held {
  const known = held.get(key);
  if (known && known.until > Date.now()) return known;
  const entry: Held = { work: read(), here: false, until: Date.now() + REUSE_MS };
  held.delete(key);
  held.set(key, entry);
  while (held.size > MAX_HELD) held.delete(held.keys().next().value as string);
  entry.work.then(() => { entry.here = true; }, () => { if (held.get(key) === entry) held.delete(key); });
  return entry;
}

/** Starts the read quietly, unless two are under way. */
export function readConversationAhead(key: string, read: () => Promise<MailConversationPage>): void {
  if (ahead.size >= MAX_AHEAD) return;
  const entry = heldConversation(key, read);
  if (entry.here) return;
  ahead.add(entry);
  const done = () => { ahead.delete(entry); };
  entry.work.then(done, done);
}
