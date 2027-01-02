import type { EmailDraftPrimaryAction } from "@/lib/agent/email-draft-tool-result";
import { EMAIL_DRAFT_SLOTS } from "@/lib/chat/open-email-drafts";
import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import type { EmailDraft } from "@/lib/services/email-delivery-service";
import {
  deleteEncryptedOwnerUiRecords,
  readEncryptedOwnerUiRecord,
  writeEncryptedOwnerUiRecord,
} from "@/lib/storage/encrypted-owner-ui-cache";

const WRITE_DELAY_MS = 400;
const NOTE_WAIT_MS = 5_000;
export const KEPT_EMAIL_NOT_NOTED = "Nothing was sent. Check that your vault is unlocked, then try again.";
const namespace = (conversationId: string) => `chat-email-draft:v1:${conversationId}`;
const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; write: () => void }>();
/** The last write or delete of each chat: whether it reached this device's storage. */
const stored = new Map<string, Promise<boolean>>();
/** Chats with words in this device's storage, which a reload would offer again. */
const onDisk = new Set<string>();
const neverLeft = new Set<string>();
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
  /** When a schedule was asked for. Its ID is made here, so the server may never have seen it. */
  scheduling?: number;
  /** The offer in the answer that opened it, so that answer does not offer it again. */
  cardId?: string;
  /** The card's own id, so "do not send" finds it after a reload. */
  cardRef?: string;
  /** Several drafts come back in the order they were opened. */
  openedAt?: number;
  /** What the answer that opened it is called. */
  from?: string[];
  /** The owner was deleting that answer. It comes back only if the answer does. */
  leaving?: true;
  /** The email a reply answers, so a new version of that reply finds it. */
  replySource?: string;
  /** Opened from Mail, so it still offers the way back. */
  fromMail?: true;
};
export type KeptEmailDraftChat = { ownerId: string; vaultKey: string | null; conversationId: string };

/**
 * Where a chat keeps its nth open draft. The first keeps the place it always had. The others
 * never start with it, because a delete removes everything that starts with the place it is given.
 */
export const keptEmailSlotId = (conversationId: string, slot: number) =>
  slot ? `${slot}/${conversationId}` : conversationId;

/** Nothing waits there: no words, and no email on its way out. */
export function isKeptEmailSlotFree(ownerId: string, id: string) {
  const key = `${ownerId}:${id}`;
  return !pending.has(key) && !onDisk.has(key) && !isKeptEmailSending(ownerId, id);
}

/** Keeps the unsent email of one chat on this device, sealed with the owner's vault key. */
export function keepEmailDraft({ ownerId, vaultKey, conversationId }: KeptEmailDraftChat,
  value: KeptEmailDraft, { now = false } = {}): number {
  const key = `${ownerId}:${conversationId}`;
  const write = () => {
    clearTimeout(pending.get(key)?.timer);
    pending.delete(key);
    stored.set(key, snapshotValidatedAuthSessionOwner()?.userId !== ownerId ? Promise.resolve(false)
      : writeEncryptedOwnerUiRecord({ ownerId, vaultKey, namespace: namespace(conversationId), value }).then((ok) => {
        if (ok) onDisk.add(key);
        return ok;
      }, () => false));
  };
  clearTimeout(pending.get(key)?.timer);
  if (now) write();
  else pending.set(key, { timer: setTimeout(write, WRITE_DELAY_MS), write });
  return nextVersion(key);
}

/** Called when the vault locks: nothing may be written with the old key. */
export function lockKeptEmailDrafts() {
  for (const { timer } of pending.values()) clearTimeout(timer);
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

function remove(ownerId: string, conversationId: string): Promise<boolean> {
  const key = `${ownerId}:${conversationId}`;
  const removed = deleteEncryptedOwnerUiRecords(ownerId, namespace(conversationId)).then((ok) => {
    if (ok) onDisk.delete(key);
    return ok;
  }, () => false);
  stored.set(key, removed);
  return removed;
}

/** True once a reload can no longer offer words that are about to leave without knowing which send took them. */
async function isNoted({ ownerId, conversationId }: KeptEmailDraftChat): Promise<boolean> {
  const key = `${ownerId}:${conversationId}`;
  pending.get(key)?.write();
  let last: Promise<boolean> | undefined;
  let ok: boolean | undefined;
  do {
    last = stored.get(key);
    ok = await last;
  } while (last !== stored.get(key));
  return ok || !onDisk.has(key) || remove(ownerId, conversationId);
}

/** Wait for this before the email leaves. False when it must not go, as nothing could note that it did:
 * the vault locked, or this device could not save it. */
export async function markKeptEmailPrepared(attemptId: string, actionId: string, scheduling?: number): Promise<boolean> {
  const item = sending.get(attemptId);
  if (!item) return true;
  if (!item.value) return false;
  if (holdsItsWords(item)) {
    item.version = keepEmailDraft(item.chat, { ...item.value, actionId, ...(scheduling && { scheduling }) }, { now: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const noted = await Promise.race([
    isNoted(item.chat), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), NOTE_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  const mayLeave = noted && Boolean(sending.get(attemptId)?.value);
  if (!mayLeave) neverLeft.add(actionId);
  return mayLeave;
}

/** This page refused to let that send go, whatever its status says. */
export const keptEmailNeverLeft = (actionId: string) => neverLeft.has(actionId);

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

const record = (part: unknown) => part && typeof part === "object" && !Array.isArray(part)
  ? part as Record<string, unknown> : null;
const text = (part: unknown) => typeof part === "string" && part ? part : undefined;
const time = (part: unknown) => typeof part === "number" && Number.isFinite(part) ? part : undefined;

/**
 * A kept record as it can be used, or null when it holds no email. Built only from parts that were
 * checked here, so nothing after this has to doubt what it reads.
 */
function readable(value: unknown): KeptEmailDraft | null {
  const kept = record(value);
  const draft = record(kept?.draft);
  if (!kept || !draft || typeof draft.body !== "string" || typeof draft.to !== "string") return null;
  // It may have gone out with a send nobody can name any more, so it is not offered again.
  if (kept.actionId !== undefined && !text(kept.actionId)) return null;
  // The account it goes out from is never guessed.
  const box = record(draft.senderMailbox);
  const [account, connection, address] = [text(box?.account), text(box?.connection), text(box?.address)];
  const senderMailbox = account && connection && address ? { account, connection, address } : undefined;
  if (draft.senderMailbox !== undefined && !senderMailbox) return null;
  // Every other part of an email is text.
  const words = Object.fromEntries(Object.entries(draft).filter(([, part]) => typeof part === "string"));
  const replyTo = record(kept.replyTo);
  const sourceId = text(replyTo?.sourceId);
  const options = record(kept.options);
  const kind = options?.primaryAction;
  return {
    draft: { cc: "", bcc: "", subject: "", ...words, to: draft.to, body: draft.body, ...(senderMailbox && { senderMailbox }) },
    instruction: text(kept.instruction) ?? "",
    options: {
      primaryAction: kind === "send" || kind === "save_draft" || kind === "schedule" ? kind : undefined,
      scheduledSendAt: text(options?.scheduledSendAt), scheduledSendDisplay: text(options?.scheduledSendDisplay),
      credentialWarning: options?.credentialWarning ? true : undefined,
    },
    replyTo: sourceId ? { sourceId, expectedAccount: text(replyTo?.expectedAccount) ?? null } : undefined,
    actionId: text(kept.actionId), scheduling: time(kept.scheduling),
    cardId: text(kept.cardId), cardRef: text(kept.cardRef), replySource: text(kept.replySource), openedAt: time(kept.openedAt),
    from: Array.isArray(kept.from) ? kept.from.filter((id): id is string => Boolean(text(id))) : undefined,
    leaving: kept.leaving === true || undefined,
  };
}

export async function readKeptEmailDraft({ ownerId, vaultKey, conversationId }: KeptEmailDraftChat) {
  const version = keptEmailDraftVersion(ownerId, conversationId);
  const kept = await readEncryptedOwnerUiRecord<unknown>({ ownerId, vaultKey, namespace: namespace(conversationId) });
  if (!kept) return null;
  onDisk.add(`${ownerId}:${conversationId}`);
  const value = readable(kept.value);
  // Nothing can ever show it, so it gives its place back.
  if (!value) dropKeptEmailDraft(ownerId, conversationId, version);
  return value;
}

/**
 * Changes every email this chat keeps that `matches`, or with null forgets it. Reads what is stored,
 * so an email that is not on screen is found as well. Nothing is written once `mayWrite` says no.
 */
export async function changeKeptEmails(
  { ownerId, vaultKey, conversationId }: KeptEmailDraftChat,
  matches: (kept: KeptEmailDraft) => boolean,
  change: (kept: KeptEmailDraft) => KeptEmailDraft | null,
  mayWrite: () => boolean,
): Promise<void> {
  await Promise.all(EMAIL_DRAFT_SLOTS.map(async (slot) => {
    const id = keptEmailSlotId(conversationId, slot);
    const key = `${ownerId}:${id}`;
    let version: number;
    let kept: KeptEmailDraft | null;
    do {
      if (!mayWrite()) return;
      pending.get(key)?.write();
      await stored.get(key);
      version = keptEmailDraftVersion(ownerId, id);
      kept = await readKeptEmailDraft({ ownerId, vaultKey, conversationId: id }).catch(() => null);
    } while (version !== keptEmailDraftVersion(ownerId, id));
    if (!kept || !mayWrite() || !matches(kept)) return;
    const next = change(kept);
    if (!next) dropKeptEmailDraft(ownerId, id);
    // One on its way out keeps the record its send wrote, or it could be offered again after it left.
    else if (!isKeptEmailSending(ownerId, id)) keepEmailDraft({ ownerId, vaultKey, conversationId: id }, next, { now: true });
    // Done only when it is on this device, so the next read finds it.
    await stored.get(key);
  }));
}

/** Called once the email is sent or dismissed, so it can never come back. With a version, only if
 * nothing newer was written in that chat. */
export function dropKeptEmailDraft(ownerId: string, conversationId: string, version?: number) {
  const key = `${ownerId}:${conversationId}`;
  if (version !== undefined && version !== keptEmailDraftVersion(ownerId, conversationId)) return;
  nextVersion(key);
  clearTimeout(pending.get(key)?.timer);
  pending.delete(key);
  void remove(ownerId, conversationId);
}
