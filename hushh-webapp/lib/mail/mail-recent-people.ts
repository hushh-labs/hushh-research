/**
 * The people each mailbox wrote to and heard from lately, so half a name finds them in To, Cc and Bcc.
 *
 * Read once for each mailbox, the first time a name is typed, and kept in memory only. Everything is
 * dropped when the vault locks or a mailbox connection changes. A failure is not kept.
 */
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { PRIVATE_MAIL_GRANTS_CHANGED } from "@/lib/services/private-google-connections";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

type People = Awaited<ReturnType<typeof MailFollowupsService.recentPeople>>;

const held = new Map<string, Promise<People>>();
let reading = new AbortController();
let unlocked = snapshotVaultUnlockGeneration();

export function forgetRecentPeople(): void {
  reading.abort();
  reading = new AbortController();
  held.clear();
}
subscribeVaultSessionEpoch(() => {
  // A silent renewal of the session is not a lock.
  const now = snapshotVaultUnlockGeneration();
  if (now === unlocked) return;
  unlocked = now;
  forgetRecentPeople();
});
if (typeof window !== "undefined") window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, forgetRecentPeople);

/** Null when the owner's agent is older and cannot say. */
export function recentPeople(box: FollowupMailbox): Promise<People> {
  const key = JSON.stringify([box.account, box.connection]);
  const known = held.get(key);
  if (known) return known;
  const work = MailFollowupsService.recentPeople(box, reading.signal);
  held.set(key, work);
  work.catch(() => { if (held.get(key) === work) held.delete(key); });
  return work;
}
