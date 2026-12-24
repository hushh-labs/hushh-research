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
};
type Chat = { ownerId: string; vaultKey: string | null; conversationId: string };

/** Keeps the unsent email of one chat on this device, sealed with the owner's vault key. */
export function keepEmailDraft({ ownerId, vaultKey, conversationId }: Chat, value: KeptEmailDraft) {
  const key = `${ownerId}:${conversationId}`;
  clearTimeout(pending.get(key));
  pending.set(key, setTimeout(() => {
    pending.delete(key);
    if (snapshotValidatedAuthSessionOwner()?.userId !== ownerId) return;
    void writeEncryptedOwnerUiRecord({ ownerId, vaultKey, namespace: namespace(conversationId), value });
  }, WRITE_DELAY_MS));
}

export async function readKeptEmailDraft({ ownerId, vaultKey, conversationId }: Chat) {
  const kept = await readEncryptedOwnerUiRecord<KeptEmailDraft>({ ownerId, vaultKey, namespace: namespace(conversationId) });
  return kept?.value ?? null;
}

/** Called once the email is sent or dismissed, so it can never come back. */
export function dropKeptEmailDraft(ownerId: string, conversationId: string) {
  clearTimeout(pending.get(`${ownerId}:${conversationId}`));
  void deleteEncryptedOwnerUiRecords(ownerId, namespace(conversationId)).catch(() => undefined);
}
