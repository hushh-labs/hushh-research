import type { EmailDraftPrimaryAction } from "@/lib/agent/email-draft-tool-result";
import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import type { EmailDraft } from "@/lib/services/email-delivery-service";
import {
  deleteEncryptedOwnerUiRecords,
  readEncryptedOwnerUiRecord,
  writeEncryptedOwnerUiRecord,
} from "@/lib/storage/encrypted-owner-ui-cache";

const WRITE_DELAY_MS = 400;
const namespace = (conversationId: string) => `chat-email-draft:v1:${conversationId}`;
const pending = new Map<string, ReturnType<typeof setTimeout>>();
/** Goes up with every change, so the result of an old send cannot touch newer words. */
const versions = new Map<string, number>();
const nextVersion = (key: string) => {
  const version = (versions.get(key) ?? 0) + 1;
  versions.set(key, version);
  return version;
};

/** Emails on their way out. Kept here, not in the page, so one that closes and opens again still knows.
 * A lock forgets the words and the key, never which email is out. */
type SendingEmailDraft = { chat: KeptEmailDraftChat; value: KeptEmailDraft | null; version: number };
const sending = new Map<string, SendingEmailDraft>();
const reopeners = new Set<(ownerId: string, conversationId: string) => void>();

export type KeptEmailDraft = {
  draft: EmailDraft;
  instruction: string;
  options: {
    primaryAction?: EmailDraftPrimaryAction;
    scheduledSendAt?: string | null;
    scheduledSendDisplay?: string | null;
    credentialWarning?: boolean;
  };
  /** The email a reply from Mail answers, so its short-lived reference can be renewed. */
  replyTo?: { sourceId: string; expectedAccount: string | null };
  /** The send that took these words. They come back only if it did not go out. */
  actionId?: string;
};
export type KeptEmailDraftChat = { ownerId: string; vaultKey: string | null; conversationId: string };

/** Keeps the unsent email of one chat on this device, sealed with the owner's vault key. */
export function keepEmailDraft({ ownerId, vaultKey, conversationId }: KeptEmailDraftChat,
  value: KeptEmailDraft, { now = false } = {}): number {
  const key = `${ownerId}:${conversationId}`;
  clearTimeout(pending.get(key));
  const write = () => {
    pending.delete(key);
    if (snapshotValidatedAuthSessionOwner()?.userId !== ownerId) return;
    void writeEncryptedOwnerUiRecord({ ownerId, vaultKey, namespace: namespace(conversationId), value });
  };
  if (now) write();
  else pending.set(key, setTimeout(write, WRITE_DELAY_MS));
  return nextVersion(key);
}

/** Called when the vault locks: nothing may be written with the old key. */
export function lockKeptEmailDrafts() {
  for (const timer of pending.values()) clearTimeout(timer);
  pending.clear();
  for (const item of sending.values()) {
    item.value = null;
    item.chat = { ...item.chat, vaultKey: null };
  }
}

export function startKeptEmailSend(attemptId: string, chat: KeptEmailDraftChat, value: KeptEmailDraft) {
  sending.set(attemptId, { chat, value, version: keepEmailDraft(chat, value, { now: true }) });
}

const holdsItsWords = ({ chat, version }: SendingEmailDraft) =>
  keptEmailDraftVersion(chat.ownerId, chat.conversationId) === version;

/** False when the vault locked before the email left. It must not go, as nothing could note that it did. */
export function markKeptEmailPrepared(attemptId: string, actionId: string): boolean {
  const item = sending.get(attemptId);
  if (!item) return true;
  if (!item.value) return false;
  if (holdsItsWords(item)) item.version = keepEmailDraft(item.chat, { ...item.value, actionId }, { now: true });
  return true;
}

/** Its words go only once the email is surely sent. `offerAgain` brings them back on screen when no
 * page shows that the send failed. */
export function settleKeptEmailSend(attemptId: string | null | undefined,
  outcome: "sent" | "failed" | "unknown", offerAgain = false) {
  const item = attemptId ? sending.get(attemptId) : undefined;
  if (!attemptId || !item) return;
  sending.delete(attemptId);
  const { chat, value, version } = item;
  if (outcome === "sent") dropKeptEmailDraft(chat.ownerId, chat.conversationId, version);
  if (outcome !== "failed") return;
  if (value && holdsItsWords(item)) keepEmailDraft(chat, value, { now: true });
  if (offerAgain || !value) for (const reopen of reopeners) reopen(chat.ownerId, chat.conversationId);
}

export function isKeptEmailSending(ownerId: string, conversationId: string) {
  return [...sending.values()].some((item) =>
    item.chat.ownerId === ownerId && item.chat.conversationId === conversationId && holdsItsWords(item));
}

export function onKeptEmailOfferedAgain(reopen: (ownerId: string, conversationId: string) => void) {
  reopeners.add(reopen);
  return () => { reopeners.delete(reopen); };
}

export function keptEmailDraftVersion(ownerId: string, conversationId: string) {
  return versions.get(`${ownerId}:${conversationId}`) ?? 0;
}

export async function readKeptEmailDraft({ ownerId, vaultKey, conversationId }: KeptEmailDraftChat) {
  const kept = await readEncryptedOwnerUiRecord<KeptEmailDraft>({ ownerId, vaultKey, namespace: namespace(conversationId) });
  return kept?.value ?? null;
}

/** Called once the email is sent or dismissed, so it can never come back. With a version, only if
 * nothing newer was written in that chat. */
export function dropKeptEmailDraft(ownerId: string, conversationId: string, version?: number) {
  const key = `${ownerId}:${conversationId}`;
  if (version !== undefined && version !== keptEmailDraftVersion(ownerId, conversationId)) return;
  nextVersion(key);
  clearTimeout(pending.get(key));
  pending.delete(key);
  void deleteEncryptedOwnerUiRecords(ownerId, namespace(conversationId)).catch(() => undefined);
}
